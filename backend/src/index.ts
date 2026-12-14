import express from "express";
import cors from "cors";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import multer from "multer";
import path from "path";
import fs from "fs";
import {randomBytes} from "crypto";
import {
  Prisma, PrismaClient, Role, ItemStatus, ChecklistStatus, Recurrence, WorkType, PostponeStatus
} from "@prisma/client";
import { z } from "zod";

const prisma = new PrismaClient();
const app = express();
const port = Number(process.env.PORT || 4000);
const secret = process.env.JWT_SECRET || "dev-secret";
const telegramToken = process.env.TELEGRAM_BOT_TOKEN?.trim() || "";
const uploadDir = process.env.UPLOAD_DIR || path.resolve("uploads");
fs.mkdirSync(uploadDir, { recursive: true });

app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use("/uploads", express.static(uploadDir));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${path.extname(file.originalname)}`)
});
const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, /\.(pdf|docx?|xlsx?|csv|txt|odt|ods|pptx?|png|jpe?g|gif|webp|bmp)$/i.test(file.originalname))
});

type TokenUser = { id: string; role: Role; username: string };
declare global { namespace Express { interface Request { user?: TokenUser } } }

async function auth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  try {
    const decoded = jwt.verify(token, secret) as TokenUser;
    const current = await prisma.user.findFirst({where:{id:decoded.id,active:true,deletedAt:null,loginDisabled:false},select:{id:true,role:true,username:true}});
    if(!current||!current.username)return res.status(401).json({error:"Обліковий запис заблоковано або видалено"});
    req.user={id:current.id,role:current.role,username:current.username}; next();
  } catch { return res.status(401).json({ error: "Invalid token" }); }
}

function routeParam(value: string | string[] | undefined): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  throw new Error("Missing route parameter");
}

function allow(...roles: Role[]) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
    next();
  };
}

const executorWhere = {OR:[{role:{in:[Role.ADMIN,Role.MANAGER]}},{role:Role.EMPLOYEE,isExecutor:true},{role:Role.EMPLOYEE,isExecutor:null,loginDisabled:false}]};
const userSelect = { isExecutor:true,loginDisabled:true,id:true, name:true, username:true, position:true, role:true, active:true, mustChangePassword:true, deletedAt:true, telegramChatId:true, canViewGroupTasks:true, groups:{include:{group:true}} } as const;
const customerSelect = {id:true,name:true,position:true,groups:{include:{group:true}}} as const;
const listInclude = {
  taskCategory:true,
  customer:{select:customerSelect},
  assignee:{ select:{ id:true,name:true,username:true,position:true,role:true } },
  createdBy:{ select:{ id:true,name:true,position:true,role:true } },
  assignments:{ include:{ user:{ select:{ id:true,name:true,username:true,position:true,role:true } } }, orderBy:{assignedAt:"asc" as const} },
  items:{ include:{ attachments:true }, orderBy:{ sortOrder:"asc" as const } },
  attachments:true,
  postponeRequests:{ where:{ status:PostponeStatus.PENDING }, include:{ requester:{select:{id:true,name:true,position:true}} }, orderBy:{createdAt:"desc" as const} }
};
const detailInclude = {
  taskCategory:true,
  customer:{select:customerSelect},
  assignee:{select:{id:true,name:true,username:true,position:true,role:true}},
  assignments:{include:{user:{select:{id:true,name:true,username:true,position:true,role:true}}},orderBy:{assignedAt:"asc" as const}},
  createdBy:{select:{id:true,name:true}},
  items:{include:{attachments:true},orderBy:{sortOrder:"asc" as const}},
  attachments:true,
  comments:{include:{author:{select:{id:true,name:true}}},orderBy:{createdAt:"asc" as const}},
  postponeRequests:{include:{requester:{select:{id:true,name:true,position:true}},decidedBy:{select:{id:true,name:true}}},orderBy:{createdAt:"desc" as const}}
};

function formatUaDate(date: Date | null | undefined) {
  if (!date) return "—";
  return new Intl.DateTimeFormat("uk-UA",{day:"2-digit",month:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit",hour12:false,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}).format(date);
}

async function sendTelegram(chatId: string | null | undefined, text: string) {
  if (!telegramToken || !chatId) return false;
  try {
    const response = await fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({chat_id:chatId,text})
    });
    if(!response.ok){console.error("Telegram sendMessage failed", response.status, await response.text());return false;}
    return true;
  } catch (error) { console.error("Telegram notification error", error); return false; }
}

async function notifyUsers(userIds: string[], text: string) {
  if(!telegramToken || !userIds.length) return;
  const users=await prisma.user.findMany({where:{id:{in:[...new Set(userIds)]},active:true,deletedAt:null,telegramChatId:{not:null}},select:{id:true,telegramChatId:true}});
  await Promise.all(users.map(u=>sendTelegram(u.telegramChatId,text)));
}

async function runDeadlineNotifications(){
  if(!telegramToken)return;
  const now=new Date(); const soon=new Date(now.getTime()+24*60*60*1000);
  const rows=await prisma.checklist.findMany({
    where:{dueDate:{not:null,gt:now,lte:soon},status:{notIn:[ChecklistStatus.COMPLETED,ChecklistStatus.OVERDUE,ChecklistStatus.DEFERRED]}},
    include:{assignee:{select:{id:true,telegramChatId:true,active:true}},assignments:{include:{user:{select:{id:true,telegramChatId:true,active:true}}}}}
  });
  for(const work of rows){
    const users=work.assignments.length?work.assignments.map(a=>a.user):[work.assignee];
    if(!work.dueDate) continue;
    for(const u of users){
      if(!u.active||!u.telegramChatId)continue;
      const key=`due24:${work.id}:${u.id}:${work.dueDate.toISOString()}`;
      if(await prisma.notificationLog.findUnique({where:{key}}))continue;
      const ok=await sendTelegram(u.telegramChatId,`⏰ CheckFlow: скоро завершується ${work.type===WorkType.TASK?"завдання":"чекліст"} «${work.title}». Термін: ${formatUaDate(work.dueDate)}.`);
      if(ok)await prisma.notificationLog.create({data:{key}}).catch(()=>undefined);
    }
  }
}

function kyivDayKey(date: Date) {
  const parts=new Intl.DateTimeFormat("en-US",{timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(date);
  const get=(t:string)=>parts.find(p=>p.type===t)?.value||""; return `${get("year")}-${get("month")}-${get("day")}`;
}
function isFutureStartDay(date: Date) { return kyivDayKey(date)>kyivDayKey(new Date()); }

function nextDueDate(date: Date | null, recurrence: Recurrence, recurrenceDays?: number | null) {
  if (!date) return new Date();
  const next = new Date(date);
  if (recurrence === Recurrence.WEEKLY) next.setDate(next.getDate() + 7);
  if (recurrence === Recurrence.MONTHLY) next.setMonth(next.getMonth() + 1);
  if (recurrence === Recurrence.CUSTOM_DAYS) next.setDate(next.getDate() + Math.max(1, recurrenceDays || 1));
  return next;
}

async function createNextOccurrence(checklistId: string) {
  const c = await prisma.checklist.findUnique({ where: { id: checklistId }, include: { items: true, assignments:true } });
  if (!c || c.recurrence === Recurrence.NONE || !c.dueDate || !c.startDate) return;
  const next = nextDueDate(c.dueDate, c.recurrence, c.recurrenceDays);
  const exists = await prisma.checklist.findFirst({ where: { title:c.title, type:c.type, assigneeId:c.assigneeId, dueDate:next } });
  if (exists) return;
  const previousIds = c.assignments.length ? c.assignments.map(a=>a.userId) : [c.assigneeId];
  const eligible=await prisma.user.findMany({where:{id:{in:previousIds},active:true,deletedAt:null,loginDisabled:false,...executorWhere},select:{id:true}});
  const assignmentIds=previousIds.filter(id=>eligible.some(u=>u.id===id));if(!assignmentIds.length)return;
  await prisma.checklist.create({ data: {
    type:c.type, title:c.title, description:c.description, startDate:nextDueDate(c.startDate, c.recurrence, c.recurrenceDays), dueDate:next, recurrence:c.recurrence, recurrenceDays:c.recurrenceDays, status:isFutureStartDay(nextDueDate(c.startDate,c.recurrence,c.recurrenceDays))?ChecklistStatus.SCHEDULED:ChecklistStatus.OPEN,
    taskCategoryId:c.taskCategoryId,customerId:c.customerId,assigneeId:assignmentIds[0] || c.assigneeId, createdById:c.createdById,
    assignments:{create:assignmentIds.map(userId=>({userId}))},
    items: c.type === WorkType.CHECKLIST ? { create:c.items.map(i=>({title:i.title,description:i.description,requiresPhoto:i.requiresPhoto,sortOrder:i.sortOrder})) } : undefined
  }});
}

async function refreshOneStatus(checklistId: string) {
  const c = await prisma.checklist.findUnique({ where:{id:checklistId}, include:{items:true} });
  if (!c) return;
  const now = new Date();
  if ((c.status === ChecklistStatus.COMPLETED && c.type === WorkType.TASK) || (c.status === ChecklistStatus.SCHEDULED && !c.startDate && !c.dueDate) || (c.status === ChecklistStatus.COMPLETED && !c.startDate && !c.dueDate)) return;
  let status: ChecklistStatus = c.status;
  let completedAt: Date | null = c.completedAt;
  if (c.status === ChecklistStatus.DEFERRED || !c.startDate || !c.dueDate) {
    status = ChecklistStatus.DEFERRED;
  } else if (!isFutureStartDay(c.startDate) && c.status === ChecklistStatus.SCHEDULED) {
    status = ChecklistStatus.OPEN;
  } else if (isFutureStartDay(c.startDate)) {
    status = ChecklistStatus.SCHEDULED;
  } else if (c.type === WorkType.CHECKLIST) {
    if (c.items.length && c.items.every(i=>i.status===ItemStatus.DONE||i.status===ItemStatus.CLOSED)) {
      status = ChecklistStatus.COMPLETED;
      const itemCompletionTimes = c.items.map(i=>i.completedAt).filter((d): d is Date=>!!d);
      completedAt = itemCompletionTimes.length ? new Date(Math.max(...itemCompletionTimes.map(d=>d.getTime()))) : (completedAt || now);
    } else if (c.dueDate < now) status = ChecklistStatus.OVERDUE;
    else if (c.items.some(i=>i.status!==ItemStatus.PENDING)) status = ChecklistStatus.IN_PROGRESS;
    else status = ChecklistStatus.OPEN;
  } else {
    if (c.dueDate < now) status = ChecklistStatus.OVERDUE;
    else if (status === ChecklistStatus.OVERDUE) status = ChecklistStatus.OPEN;
  }
  if (status !== c.status || completedAt !== c.completedAt) {
    await prisma.checklist.update({ where:{id:c.id}, data:{status,completedAt} });
  }
  if (status === ChecklistStatus.COMPLETED) await createNextOccurrence(c.id);
}

async function refreshStatuses(user?: TokenUser) {
  const where = user ? await checklistWhereForUser(user) : {};
  const rows = await prisma.checklist.findMany({ where, select:{id:true,status:true,startDate:true,dueDate:true} });
  await Promise.all(rows.filter(r=>r.status!==ChecklistStatus.COMPLETED).map(r=>refreshOneStatus(r.id)));
}

async function userCanAccessChecklist(checklistId:string,user:TokenUser){
  const where=await checklistWhereForUser(user);
  const c=await prisma.checklist.findFirst({where:{id:checklistId,...where},select:{id:true}});
  return !!c;
}

async function groupIdsForUser(userId:string){
  const rows=await prisma.userGroupMembership.findMany({where:{userId},select:{groupId:true}});
  return rows.map(r=>r.groupId);
}
async function visibleUserIds(user:TokenUser){
  if(user.role===Role.ADMIN)return null;
  const gids=await groupIdsForUser(user.id);
  if(user.role===Role.MANAGER){
    const rows=await prisma.userGroupMembership.findMany({where:{groupId:{in:gids}},select:{userId:true}});
    return [...new Set([user.id,...rows.map(r=>r.userId)])];
  }
  const me=await prisma.user.findUnique({where:{id:user.id},select:{canViewGroupTasks:true}});
  if(!me?.canViewGroupTasks)return [user.id];
  const rows=await prisma.userGroupMembership.findMany({where:{groupId:{in:gids}},select:{userId:true}});
  return [...new Set([user.id,...rows.map(r=>r.userId)])];
}
async function checklistWhereForUser(user:TokenUser){
  const ids=await visibleUserIds(user);
  if(ids===null)return {};
  return {OR:[{assigneeId:{in:ids}},{assignments:{some:{userId:{in:ids}}}}]};
}
// History visibility is based strictly on actual assignment, not on manager/team visibility.
// Group assignments are expanded into individual ChecklistAssignment rows at creation time.
function historyWhereForUser(user:TokenUser){
  if(user.role===Role.ADMIN)return {};
  return {OR:[{assigneeId:user.id},{assignments:{some:{userId:user.id}}}]};
}
async function isArchivedChecklist(id:string){
  const c=await prisma.checklist.findUnique({where:{id},select:{status:true,completedAt:true,dueDate:true}});
  if(!c)return false;
  const cutoff=new Date();cutoff.setMonth(cutoff.getMonth()-1);
  return (c.status===ChecklistStatus.COMPLETED&&!!c.completedAt&&c.completedAt<=cutoff)
    ||(c.status===ChecklistStatus.OVERDUE&&!!c.dueDate&&c.dueDate<=cutoff);
}
async function canReadChecklist(id:string,user:TokenUser){
  if(await isArchivedChecklist(id)){
    const match=await prisma.checklist.findFirst({where:{AND:[{id},historyWhereForUser(user)]},select:{id:true}});
    return !!match;
  }
  return userCanAccessChecklist(id,user);
}
async function assertAssignableUsers(user:TokenUser,userIds:string[]){
  if(await prisma.user.count({where:{id:{in:userIds},loginDisabled:false,active:true,deletedAt:null,...executorWhere}})!==new Set(userIds).size)return false;
  if(user.role===Role.ADMIN)return true;
  if(user.role===Role.EMPLOYEE)return false;
  const allowed=await visibleUserIds(user) || [];
  return userIds.every(id=>allowed.includes(id));
}
async function expandAssignees(user:TokenUser,assigneeIds:string[],groupIds:string[]=[]){
  const ids=new Set(assigneeIds);
  if(groupIds.length){
    if(user.role!==Role.ADMIN){
      const mine=await groupIdsForUser(user.id);
      if(groupIds.some(id=>!mine.includes(id)))throw new Error("GROUP_FORBIDDEN");
    }
    const members=await prisma.userGroupMembership.findMany({where:{groupId:{in:groupIds},user:{active:true,deletedAt:null,loginDisabled:false,...executorWhere}},select:{userId:true}});
    members.forEach(m=>ids.add(m.userId));
  }
  return [...ids];
}

async function initializeExecutorFlags(){
  await prisma.user.updateMany({where:{isExecutor:null,OR:[{role:{in:[Role.ADMIN,Role.MANAGER]}},{role:Role.EMPLOYEE,loginDisabled:false}]},data:{isExecutor:true}});
  await prisma.user.updateMany({where:{isExecutor:null},data:{isExecutor:false}});
}

async function ensureAssignments(){
  const rows=await prisma.checklist.findMany({select:{id:true,assigneeId:true,assignments:{select:{userId:true}}}});
  for(const row of rows){
    if(!row.assignments.some(a=>a.userId===row.assigneeId)){
      await prisma.checklistAssignment.upsert({where:{checklistId_userId:{checklistId:row.id,userId:row.assigneeId}},update:{},create:{checklistId:row.id,userId:row.assigneeId}});
    }
  }
}

async function ensurePostponeAuditComments(){
  const rows=await prisma.postponeRequest.findMany({where:{status:PostponeStatus.APPROVED,newDueDate:{not:null},decidedById:{not:null}},select:{checklistId:true,newDueDate:true,decisionNote:true,decidedById:true}});
  for(const row of rows){
    if(!row.newDueDate||!row.decidedById)continue;
    const formatted=new Intl.DateTimeFormat("uk-UA",{day:"2-digit",month:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit",timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}).format(row.newDueDate);
    const text=`Було відтерміновано до ${formatted}${row.decisionNote?`. Коментар: ${row.decisionNote}`:""}`;
    const exists=await prisma.comment.findFirst({where:{checklistId:row.checklistId,text}});
    if(!exists)await prisma.comment.create({data:{checklistId:row.checklistId,authorId:row.decidedById,text}});
  }
}

async function ensureBootstrapUser() {
  const username = process.env.BOOTSTRAP_USERNAME || "Manager";
  const password = process.env.BOOTSTRAP_PASSWORD || "manager";
  const existingByUsername = await prisma.user.findFirst({ where:{username:{equals:username,mode:"insensitive"}} });
  if (existingByUsername) return;
  const legacyAdmin = await prisma.user.findFirst({ where:{OR:[{email:"admin@local"},{role:Role.ADMIN}]}, orderBy:{createdAt:"asc"} });
  const passwordHash = await bcrypt.hash(password, 12);
  if (legacyAdmin) {
    await prisma.user.update({ where:{id:legacyAdmin.id}, data:{username,name:"Manager",passwordHash,position:"Administrator",role:Role.ADMIN,active:true,mustChangePassword:true} });
    return;
  }
  await prisma.user.create({ data:{username,name:"Manager",passwordHash,position:"Administrator",role:Role.ADMIN,mustChangePassword:true} });
}

app.get("/api/health", (_req,res)=>res.json({ok:true,version:"0.10.36",telegramConfigured:!!telegramToken}));

app.post("/api/auth/login", async (req,res)=>{
  const parsed=z.object({username:z.string().trim().min(1),password:z.string().min(1)}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Вкажіть ім’я користувача та пароль"});
  const user=await prisma.user.findFirst({where:{username:{equals:parsed.data.username,mode:"insensitive"},deletedAt:null}});
  if(!user||!user.username||!user.active||user.loginDisabled||!(await bcrypt.compare(parsed.data.password,user.passwordHash)))return res.status(401).json({error:"Невірне ім’я користувача або пароль"});
  const token=jwt.sign({id:user.id,role:user.role,username:user.username},secret,{expiresIn:"12h"});
  const full=await prisma.user.findUnique({where:{id:user.id},select:userSelect}); res.json({token,user:full});
});

app.get("/api/auth/me",auth,async(req,res)=>{
  const user=await prisma.user.findUnique({where:{id:req.user!.id},select:userSelect});
  if(!user)return res.status(401).json({error:"Unauthorized"});
  res.json(user);
});

app.post("/api/auth/change-password",auth,async(req,res)=>{
  const parsed=z.object({currentPassword:z.string().min(1),newPassword:z.string().min(8).max(128)}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Новий пароль повинен містити щонайменше 8 символів"});
  const user=await prisma.user.findUnique({where:{id:req.user!.id}});
  if(!user||!(await bcrypt.compare(parsed.data.currentPassword,user.passwordHash)))return res.status(400).json({error:"Поточний пароль вказано невірно"});
  if(await bcrypt.compare(parsed.data.newPassword,user.passwordHash))return res.status(400).json({error:"Новий пароль має відрізнятися від поточного"});
  const updated=await prisma.user.update({where:{id:user.id},data:{passwordHash:await bcrypt.hash(parsed.data.newPassword,12),mustChangePassword:false},select:userSelect});
  res.json({user:updated});
});

app.get("/api/users",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  if(req.user!.role===Role.ADMIN)return res.json(await prisma.user.findMany({where:{deletedAt:null},select:{...userSelect,createdAt:true},orderBy:{name:"asc"}}));
  const ids=await visibleUserIds(req.user!); res.json(await prisma.user.findMany({where:{id:{in:ids||[]},deletedAt:null},select:{...userSelect,createdAt:true},orderBy:{name:"asc"}}));
});
app.post("/api/users",auth,allow(Role.ADMIN),async(req,res)=>{
  const parsed=z.object({name:z.string().trim().min(2),loginDisabled:z.boolean().default(false),isExecutor:z.boolean().default(false),username:z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9._-]+$/).optional(),password:z.string().min(8).max(128).optional(),position:z.string().trim().min(2),role:z.nativeEnum(Role),telegramChatId:z.string().trim().max(64).optional().or(z.literal("")),canViewGroupTasks:z.boolean().optional().default(false),groupIds:z.array(z.string()).optional().default([])}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Некоректні дані користувача",details:parsed.error.flatten()});
  if(parsed.data.loginDisabled?parsed.data.role!==Role.EMPLOYEE:(!parsed.data.username||!parsed.data.password))return res.status(400).json({error:"Invalid login settings"});
  if(parsed.data.username&&await prisma.user.findFirst({where:{username:{equals:parsed.data.username,mode:"insensitive"}}}))return res.status(409).json({error:"Таке ім’я користувача вже існує"});
  const {password,groupIds,...data}=parsed.data;
  const row=await prisma.user.create({data:{...data,isExecutor:data.role!==Role.EMPLOYEE||data.isExecutor,telegramChatId:data.telegramChatId||null,username:data.loginDisabled?null:data.username,passwordHash:await bcrypt.hash(password||randomBytes(32).toString("hex"),12),mustChangePassword:!data.loginDisabled,groups:{create:groupIds.map(groupId=>({groupId}))}},select:userSelect});
  res.status(201).json(row);
});
app.patch("/api/users/:id",auth,allow(Role.ADMIN),async(req,res)=>{
  const id=routeParam(req.params.id);
  const parsed=z.object({name:z.string().trim().min(2).optional(),loginDisabled:z.boolean().optional(),isExecutor:z.boolean().optional(),username:z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9._-]+$/).optional(),position:z.string().trim().min(2).optional(),role:z.nativeEnum(Role).optional(),active:z.boolean().optional(),password:z.string().min(8).max(128).optional(),telegramChatId:z.string().trim().max(64).optional().or(z.literal("")),canViewGroupTasks:z.boolean().optional(),groupIds:z.array(z.string()).optional()}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Некоректні дані користувача",details:parsed.error.flatten()});
  const target=await prisma.user.findFirst({where:{id,deletedAt:null}}); if(!target)return res.status(404).json({error:"Користувача не знайдено"});
  const disabled=parsed.data.loginDisabled??target.loginDisabled;
  if(disabled&&(parsed.data.role??target.role)!==Role.EMPLOYEE)return res.status(400).json({error:"Only employees may have login disabled"});
  if(!disabled&&target.loginDisabled&&(!parsed.data.username||!parsed.data.password))return res.status(400).json({error:"Username and password required"});
  if(id===req.user!.id&&disabled)return res.status(400).json({error:"Cannot disable own login"});
  if(parsed.data.username){const duplicate=await prisma.user.findFirst({where:{id:{not:id},username:{equals:parsed.data.username,mode:"insensitive"}}});if(duplicate)return res.status(409).json({error:"Таке ім’я користувача вже існує"});}
  if(id===req.user!.id&&parsed.data.active===false)return res.status(400).json({error:"Не можна заблокувати власний обліковий запис"});
  const {password,groupIds,...data}=parsed.data;
  const updated=await prisma.$transaction(async tx=>{await tx.user.update({where:{id},data:{...data,isExecutor:(data.role??target.role)!==Role.EMPLOYEE?true:data.isExecutor??(target.role!==Role.EMPLOYEE?false:target.isExecutor),telegramChatId:data.telegramChatId===undefined?undefined:(data.telegramChatId||null),username:disabled?null:data.username,passwordHash:disabled?await bcrypt.hash(randomBytes(32).toString("hex"),12):password?await bcrypt.hash(password,12):undefined,mustChangePassword:disabled?false:password?true:undefined}});if(groupIds){await tx.userGroupMembership.deleteMany({where:{userId:id}});if(groupIds.length)await tx.userGroupMembership.createMany({data:groupIds.map(groupId=>({userId:id,groupId})),skipDuplicates:true});}return tx.user.findUnique({where:{id},select:userSelect});});
  res.json(updated);
});
app.patch("/api/users/:id/executor",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const id=routeParam(req.params.id);const parsed=z.object({isExecutor:z.boolean()}).strict().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Invalid executor setting"});
  const ids=await visibleUserIds(req.user!);if(ids&&!ids.includes(id))return res.status(403).json({error:"Forbidden"});
  const target=await prisma.user.findFirst({where:{id,deletedAt:null}});if(!target)return res.status(404).json({error:"User not found"});
  if(target.role!==Role.EMPLOYEE)return res.status(400).json({error:"Managers and administrators are always executors"});
  res.json(await prisma.user.update({where:{id},data:{isExecutor:parsed.data.isExecutor},select:userSelect}));
});
app.delete("/api/users/:id",auth,allow(Role.ADMIN),async(req,res)=>{
  const id=routeParam(req.params.id); if(id===req.user!.id)return res.status(400).json({error:"Не можна видалити власний обліковий запис"});
  const target=await prisma.user.findFirst({where:{id,deletedAt:null}}); if(!target)return res.status(404).json({error:"Користувача не знайдено"});
  await prisma.user.update({where:{id},data:{active:false,deletedAt:new Date()}}); res.json({ok:true});
});

async function customerAllowed(user:TokenUser,id:string|null|undefined){
  if(!id)return true;
  const ids=await visibleUserIds(user);
  return !!await prisma.user.findFirst({where:{id:ids?{equals:id,in:ids}:id,deletedAt:null}});
}
app.get("/api/customers",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const q=typeof req.query.q==="string"?req.query.q.trim():"";
  const ids=await visibleUserIds(req.user!);
  res.json(await prisma.user.findMany({where:{deletedAt:null,...(ids?{id:{in:ids}}:{}),...(q.length>=2?{name:{contains:q,mode:"insensitive"}}:{})},select:userSelect,orderBy:{name:"asc"}}));
});
app.post("/api/customers",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const p=z.object({name:z.string().trim().min(2).max(200),position:z.string().trim().min(2).max(200),groupId:z.string().min(1)}).safeParse(req.body);
  if(!p.success)return res.status(400).json({error:"Invalid customer details"});
  const {name,position,groupId}=p.data;
  if(req.user!.role!==Role.ADMIN&&!(await groupIdsForUser(req.user!.id)).includes(groupId))return res.status(403).json({error:"Forbidden group"});
  if(!await prisma.workGroup.findUnique({where:{id:groupId}}))return res.status(400).json({error:"Unknown group"});
  const existing=await prisma.user.findFirst({where:{name:{equals:name,mode:"insensitive"},position:{equals:position,mode:"insensitive"},deletedAt:null,groups:{some:{groupId}}},select:userSelect});
  if(existing)return res.json(existing);
  res.status(201).json(await prisma.user.create({data:{name,position,role:Role.EMPLOYEE,isExecutor:false,loginDisabled:true,mustChangePassword:false,passwordHash:await bcrypt.hash(randomBytes(32).toString("hex"),12),groups:{create:{groupId}}},select:userSelect}));
});

app.get("/api/groups",auth,async(req,res)=>{
  if(req.user!.role===Role.ADMIN)return res.json(await prisma.workGroup.findMany({include:{members:{include:{user:{select:{id:true,name:true,username:true,position:true,role:true,active:true,loginDisabled:true,isExecutor:true}}}}},orderBy:{name:"asc"}}));
  const gids=await groupIdsForUser(req.user!.id);res.json(await prisma.workGroup.findMany({where:{id:{in:gids}},include:{members:{include:{user:{select:{id:true,name:true,username:true,position:true,role:true,active:true,loginDisabled:true,isExecutor:true}}}}},orderBy:{name:"asc"}}));
});
app.post("/api/groups",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const parsed=z.object({name:z.string().trim().min(2).max(100)}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Вкажіть назву групи"});
  const actor=req.user!;
  try{
    const group=await prisma.workGroup.create({data:{name:parsed.data.name,...(actor.role===Role.MANAGER?{members:{create:{userId:actor.id}}}:{})}});
    res.status(201).json(group);
  }catch{return res.status(409).json({error:"Група з такою назвою вже існує"})}
});
app.patch("/api/groups/:id",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const id=routeParam(req.params.id);
  const parsed=z.object({name:z.string().trim().min(2).max(100)}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Вкажіть назву групи"});
  const actor=req.user!;
  if(actor.role===Role.MANAGER&&!(await groupIdsForUser(actor.id)).includes(id))return res.status(403).json({error:"Forbidden group"});
  if(!await prisma.workGroup.findUnique({where:{id},select:{id:true}}))return res.status(404).json({error:"Group not found"});
  try{res.json(await prisma.workGroup.update({where:{id},data:{name:parsed.data.name}}))}catch{return res.status(409).json({error:"Група з такою назвою вже існує"})}
});
app.delete("/api/groups/:id",auth,allow(Role.ADMIN),async(req,res)=>{const id=routeParam(req.params.id);await prisma.workGroup.delete({where:{id}});res.json({ok:true})});


app.get("/api/checklists",auth,async(req,res)=>{
  await refreshStatuses(req.user);
  const cutoff=new Date(); cutoff.setMonth(cutoff.getMonth()-1);
  const base=await checklistWhereForUser(req.user!);
  const rows=await prisma.checklist.findMany({where:{...base,NOT:{OR:[{status:ChecklistStatus.COMPLETED,completedAt:{lte:cutoff}},{status:ChecklistStatus.OVERDUE,dueDate:{lte:cutoff}}]}},include:listInclude,orderBy:[{dueDate:"asc"}]});
  res.json(rows);
});

app.get("/api/history",auth,async(req,res)=>{
  await refreshStatuses(req.user);
  const cutoff=new Date(); cutoff.setMonth(cutoff.getMonth()-1);
  const base=historyWhereForUser(req.user!);
  const rows=await prisma.checklist.findMany({where:{AND:[base,{OR:[{status:ChecklistStatus.COMPLETED,completedAt:{lte:cutoff}},{status:ChecklistStatus.OVERDUE,dueDate:{lte:cutoff}}]}]},include:listInclude,orderBy:[{dueDate:"desc"}]});
  res.json(rows);
});

// Reports follow the same access rules as active work and archived history.
app.get("/api/reports/options",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const ids=await visibleUserIds(req.user!);
  const people=await prisma.user.findMany({where:ids?{id:{in:ids}}:{},select:{...customerSelect,loginDisabled:true},orderBy:{name:"asc"}});
  const groupIds=ids===null?null:await groupIdsForUser(req.user!.id);
  const groups=await prisma.workGroup.findMany({where:groupIds===null?{}:{id:{in:groupIds}},select:{id:true,name:true},orderBy:{name:"asc"}});
  res.json({people,groups});
});
app.get("/api/reports",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const p=z.object({from:z.iso.datetime(),to:z.iso.datetime(),customerId:z.string().optional(),customerGroup:z.string().optional(),position:z.string().optional(),assigneeId:z.string().optional(),assigneeGroup:z.string().optional(),status:z.enum(["COMPLETED","NOT_COMPLETED","POSTPONED","SCHEDULED","DEFERRED"]).optional()}).safeParse(req.query);
  if(!p.success)return res.status(400).json({error:"Invalid report filters"});
  const f=p.data,from=new Date(f.from),to=new Date(f.to);
  if(from>=to)return res.status(400).json({error:"Invalid report date range"});
  const cutoff=new Date();cutoff.setMonth(cutoff.getMonth()-1);
  const archived:Prisma.ChecklistWhereInput={OR:[{status:ChecklistStatus.COMPLETED,completedAt:{lte:cutoff}},{status:ChecklistStatus.OVERDUE,dueDate:{lte:cutoff}}]};
  const scope:Prisma.ChecklistWhereInput={OR:[{AND:[await checklistWhereForUser(req.user!),{NOT:archived}]},{AND:[historyWhereForUser(req.user!),archived]}]};
  const conditions:Prisma.ChecklistWhereInput[]=[scope,{createdAt:{gte:from,lt:to}}];
  if(f.customerId||f.customerGroup||f.position)conditions.push({customer:{is:{...(f.customerId?{id:f.customerId}:{}),...(f.customerGroup?{groups:{some:{groupId:f.customerGroup}}}:{}),...(f.position?{position:f.position}:{})}}});
  if(f.assigneeId||f.assigneeGroup){
    const person:Prisma.UserWhereInput={...(f.assigneeId?{id:f.assigneeId}:{}),...(f.assigneeGroup?{groups:{some:{groupId:f.assigneeGroup}}}:{})};
    conditions.push({OR:[{assignments:{some:{user:person}}},{assignments:{none:{}},assignee:person}]});
  }
  const rows=await prisma.checklist.findMany({where:{AND:conditions},select:{id:true,createdAt:true,type:true,title:true,description:true,status:true,customer:{select:customerSelect},assignee:{select:customerSelect},assignments:{select:{user:{select:customerSelect}},orderBy:{assignedAt:"asc"}},postponeRequests:{where:{status:PostponeStatus.APPROVED},select:{id:true},take:1}},orderBy:[{createdAt:"desc"},{id:"asc"}]});
  res.json(rows.map(w=>({id:w.id,date:w.createdAt,type:w.type,title:w.title,description:w.description,customer:w.customer,assignees:w.assignments.length?w.assignments.map(a=>a.user):[w.assignee],status:w.status===ChecklistStatus.COMPLETED?"COMPLETED":w.status===ChecklistStatus.SCHEDULED?"SCHEDULED":w.status===ChecklistStatus.DEFERRED?"DEFERRED":w.postponeRequests.length?"POSTPONED":"NOT_COMPLETED"})).filter(w=>!f.status||w.status===f.status));
});

app.get("/api/checklists/:id",auth,async(req,res)=>{
  const id=routeParam(req.params.id);
  if(!(await canReadChecklist(id,req.user!)))return res.status(403).json({error:"Forbidden"});
  const current=await prisma.checklist.findUnique({where:{id},select:{status:true}});
  if(!current)return res.status(404).json({error:"Не знайдено"});
  // Historical records are immutable on read: do not recalculate their status.
  if(current.status!==ChecklistStatus.COMPLETED&&current.status!==ChecklistStatus.OVERDUE)await refreshOneStatus(id);
  const c=await prisma.checklist.findUnique({where:{id},include:detailInclude});
  if(!c)return res.status(404).json({error:"Не знайдено"});
  res.json(c);
});

async function validTaskCategory(id:string|null|undefined){return !id || !!await prisma.taskCategory.findUnique({where:{id},select:{id:true}})}
app.get("/api/task-categories",auth,allow(Role.ADMIN,Role.MANAGER),async(_req,res)=>{
  res.json(await prisma.taskCategory.findMany({orderBy:{name:"asc"},select:{id:true,name:true,_count:{select:{works:true,templates:true}}}}));
});
app.post("/api/task-categories",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const parsed=z.object({name:z.string().trim().min(1).max(120)}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Invalid task category name"});
  const name=parsed.data.name.normalize("NFC").replace(/\s+/g," ");
  const normalizedName=name.toLowerCase();
  const row=await prisma.taskCategory.upsert({where:{normalizedName},update:{},create:{name,normalizedName},select:{id:true,name:true}});
  res.json(row);
});

app.patch("/api/task-categories/:id",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const parsed=z.object({name:z.string().trim().min(1).max(120)}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Invalid task category name"});
  const name=parsed.data.name.normalize("NFC").replace(/\s+/g," ");
  try{const row=await prisma.taskCategory.update({where:{id:routeParam(req.params.id)},data:{name,normalizedName:name.toLowerCase()},select:{id:true,name:true}});res.json(row)}catch(e:any){if(e.code==="P2002")return res.status(409).json({error:"Task type already exists"});if(e.code==="P2025")return res.status(404).json({error:"Task type not found"});throw e;}
});
app.delete("/api/task-categories/:id",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  try{
    const result=await prisma.$transaction(async(tx)=>{
      const id=routeParam(req.params.id);
      // Lock the referenced row so concurrent foreign-key assignments cannot slip past the usage check.
      const locked=await tx.$queryRaw<{id:string}[]>`SELECT id FROM "TaskCategory" WHERE id = ${id} FOR UPDATE`;
      if(!locked.length)return "missing";
      const works=await tx.checklist.count({where:{taskCategoryId:id}});
      const templates=await tx.workTemplate.count({where:{taskCategoryId:id}});
      if(works+templates>0)return "used";
      await tx.taskCategory.delete({where:{id}});return "deleted";
    });
    if(result==="missing")return res.status(404).json({error:"Task type not found"});
    if(result==="used")return res.status(409).json({error:"Task type is in use"});
    res.json({ok:true});
  }catch(e:any){if(e.code==="P2003")return res.status(409).json({error:"Task type is in use"});if(e.code==="P2025")return res.status(404).json({error:"Task type not found"});throw e;}
});

const workSchema=z.object({
  taskCategoryId:z.string().min(1).nullable().optional(),
  customerId:z.string().min(1).nullable().optional(),
  type:z.nativeEnum(WorkType).default(WorkType.CHECKLIST),title:z.string().trim().min(3),description:z.string().optional(),deferred:z.boolean().optional().default(false),scheduled:z.boolean().optional().default(false),startDate:z.string().datetime().nullable().optional(),dueDate:z.string().datetime().nullable().optional(),assigneeIds:z.array(z.string().min(1)).max(100).default([]),groupIds:z.array(z.string().min(1)).max(50).optional().default([]),recurrence:z.nativeEnum(Recurrence).default(Recurrence.NONE),recurrenceDays:z.number().int().min(1).max(365).nullable().optional(),
  items:z.array(z.object({id:z.string().optional(),title:z.string().trim().min(1),description:z.string().optional(),requiresPhoto:z.boolean().default(false)})).optional().default([])
});

app.post("/api/checklists",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const parsed=workSchema.safeParse(req.body); if(!parsed.success)return res.status(400).json({error:"Некоректні дані",details:parsed.error.flatten()});
  if(parsed.data.type===WorkType.CHECKLIST&&parsed.data.items.length<1)return res.status(400).json({error:"Чекліст повинен містити хоча б один пункт"});
  if(parsed.data.recurrence===Recurrence.CUSTOM_DAYS&&!parsed.data.recurrenceDays)return res.status(400).json({error:"Вкажіть кількість днів для повторення"});
  if(!parsed.data.deferred&&!parsed.data.scheduled&&(!parsed.data.startDate||!parsed.data.dueDate))return res.status(400).json({error:"Вкажіть дату початку та термін виконання"});
  if(!parsed.data.deferred&&!parsed.data.scheduled&&new Date(parsed.data.dueDate!)<=new Date(parsed.data.startDate!))return res.status(400).json({error:"Термін виконання має бути пізніше дати початку"});
  if(!await validTaskCategory(parsed.data.taskCategoryId))return res.status(400).json({error:"Invalid task category"});
  if(!await customerAllowed(req.user!,parsed.data.customerId))return res.status(403).json({error:"Forbidden customer"});
  const {items,assigneeIds,groupIds,deferred,scheduled,...data}=parsed.data;
  let uniqueAssigneeIds:string[]; try{uniqueAssigneeIds=await expandAssignees(req.user!,assigneeIds,groupIds)}catch{return res.status(403).json({error:"Немає доступу до вибраної групи"})} if(!uniqueAssigneeIds.length)return res.status(400).json({error:"Додайте виконавця або групу"}); if(!(await assertAssignableUsers(req.user!,uniqueAssigneeIds)))return res.status(403).json({error:"Менеджер може призначати лише користувачів своїх груп"});
  if(deferred&&scheduled)return res.status(400).json({error:"Choose one date mode"}); const startDate=deferred||scheduled?null:new Date(data.startDate!); const dueDate=deferred||scheduled?null:new Date(data.dueDate!);
  const row=await prisma.checklist.create({data:{...data,startDate,dueDate,status:scheduled?ChecklistStatus.SCHEDULED:deferred?ChecklistStatus.DEFERRED:isFutureStartDay(startDate!)?ChecklistStatus.SCHEDULED:ChecklistStatus.OPEN,assigneeId:uniqueAssigneeIds[0],createdById:req.user!.id,assignments:{create:uniqueAssigneeIds.map(userId=>({userId}))},items:data.type===WorkType.CHECKLIST?{create:items.map((i,idx)=>({title:i.title,description:i.description,requiresPhoto:i.requiresPhoto,sortOrder:idx}))}:undefined},include:listInclude});
  void notifyUsers(uniqueAssigneeIds,`📌 CheckFlow: вам призначено ${row.type===WorkType.TASK?"завдання":"чекліст"} «${row.title}». ${row.dueDate?`Термін: ${formatUaDate(row.dueDate)}.`:scheduled?"Запис заплановано без дат.":"Запис відкладено без терміну."}`);
  res.status(201).json(row);
});

app.patch("/api/checklists/:id",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const id=routeParam(req.params.id); const existing=await prisma.checklist.findUnique({where:{id},include:{items:true}}); if(!existing)return res.status(404).json({error:"Не знайдено"});
  if(!(await userCanAccessChecklist(id,req.user!)))return res.status(403).json({error:"Forbidden"});
  const parsed=workSchema.partial().safeParse(req.body); if(!parsed.success)return res.status(400).json({error:"Некоректні дані",details:parsed.error.flatten()});
  const data=parsed.data; if(!await validTaskCategory(data.taskCategoryId))return res.status(400).json({error:"Invalid task category"}); if(data.customerId!==existing.customerId&&!await customerAllowed(req.user!,data.customerId))return res.status(403).json({error:"Forbidden customer"}); const type=data.type??existing.type;
  const effectiveRecurrence=data.recurrence??existing.recurrence; const effectiveRecurrenceDays=data.recurrenceDays!==undefined?data.recurrenceDays:existing.recurrenceDays;
  if(effectiveRecurrence===Recurrence.CUSTOM_DAYS&&!effectiveRecurrenceDays)return res.status(400).json({error:"Вкажіть кількість днів для повторення"});
  if(type===WorkType.CHECKLIST&&data.items&&data.items.length<1)return res.status(400).json({error:"Чекліст повинен містити хоча б один пункт"});
  const deferred=data.deferred??(data.scheduled===undefined&&existing.status===ChecklistStatus.DEFERRED); const scheduled=data.scheduled??(data.deferred===undefined&&existing.status===ChecklistStatus.SCHEDULED&&!existing.startDate); if(deferred&&scheduled)return res.status(400).json({error:"Choose one date mode"}); const undated=deferred||scheduled; const effectiveStart=undated?null:(data.startDate?new Date(data.startDate):existing.startDate); const effectiveDue=undated?null:(data.dueDate?new Date(data.dueDate):existing.dueDate);
  if(!undated&&(!effectiveStart||!effectiveDue))return res.status(400).json({error:"Вкажіть дату початку та термін виконання"});
  if(!undated&&effectiveDue!<=effectiveStart!)return res.status(400).json({error:"Термін виконання має бути пізніше дати початку"});
  let effectiveAssigneeIds:string[]|undefined;
  if(data.assigneeIds||data.groupIds){try{effectiveAssigneeIds=await expandAssignees(req.user!,data.assigneeIds||[],data.groupIds||[])}catch{return res.status(403).json({error:"Немає доступу до вибраної групи"})}if(!effectiveAssigneeIds.length)return res.status(400).json({error:"Додайте виконавця або групу"});if(!(await assertAssignableUsers(req.user!,effectiveAssigneeIds)))return res.status(403).json({error:"Менеджер може призначати лише користувачів своїх груп"});}
  const result=await prisma.$transaction(async tx=>{
    if(effectiveAssigneeIds){
      await tx.checklistAssignment.deleteMany({where:{checklistId:id}});
      await tx.checklistAssignment.createMany({data:effectiveAssigneeIds.map(userId=>({checklistId:id,userId})),skipDuplicates:true});
    }
    if(data.items){
      const keepIds=data.items.map(i=>i.id).filter((x):x is string=>!!x);
      await tx.checklistItem.deleteMany({where:{checklistId:id,id:{notIn:keepIds}}});
      for(let idx=0;idx<data.items.length;idx++){
        const i=data.items[idx];
        if(i.id) await tx.checklistItem.update({where:{id:i.id},data:{title:i.title,description:i.description,requiresPhoto:i.requiresPhoto,sortOrder:idx}});
        else await tx.checklistItem.create({data:{checklistId:id,title:i.title,description:i.description,requiresPhoto:i.requiresPhoto,sortOrder:idx}});
      }
    }
    if(type===WorkType.TASK&&existing.items.length) await tx.checklistItem.deleteMany({where:{checklistId:id}});
    const {items,assigneeIds,groupIds,deferred:deferredFlag,scheduled:scheduledFlag,...meta}=data;
    const primaryAssigneeId=effectiveAssigneeIds?.[0];
    return tx.checklist.update({where:{id},data:{...meta,assigneeId:primaryAssigneeId,startDate:effectiveStart,dueDate:effectiveDue,status:scheduled?ChecklistStatus.SCHEDULED:deferred?ChecklistStatus.DEFERRED:(!existing.startDate||existing.status===ChecklistStatus.DEFERRED)?ChecklistStatus.OPEN:undefined,completedAt:undated?null:undefined},include:detailInclude});
  });
  await refreshOneStatus(id); res.json(result);
});

app.delete("/api/checklists/:id",auth,allow(Role.ADMIN),async(req,res)=>{
  const id=routeParam(req.params.id);
  const existing=await prisma.checklist.findUnique({where:{id},include:{items:{include:{attachments:true}},attachments:true}});
  if(!existing)return res.status(404).json({error:"Не знайдено"});
  const files=[...existing.attachments.map(a=>a.filePath),...existing.items.flatMap(item=>item.attachments.map(a=>a.filePath))];
  await prisma.checklist.delete({where:{id}});
  for(const filePath of files){
    const fileName=path.basename(filePath);
    try{await fs.promises.unlink(path.join(uploadDir,fileName));}catch(err:any){if(err?.code!=="ENOENT")console.error("Failed to remove attachment",fileName,err);}
  }
  res.json({ok:true});
});

app.post("/api/checklists/:id/board-state",auth,async(req,res)=>{
  const parsed=z.object({status:z.enum(["DEFERRED","COMPLETED","OPEN","IN_PROGRESS","SCHEDULED","OVERDUE"]),startDate:z.string().datetime().optional(),dueDate:z.string().datetime().optional()}).safeParse(req.body); if(!parsed.success)return res.status(400).json({error:"Некоректний статус"});
  const id=routeParam(req.params.id); const c=await prisma.checklist.findUnique({where:{id}}); if(!c)return res.status(404).json({error:"Не знайдено"});
  if(!(await userCanAccessChecklist(id,req.user!)))return res.status(403).json({error:"Forbidden"});
  const target=parsed.data.status as ChecklistStatus;
  if(target===ChecklistStatus.SCHEDULED){return res.json(await prisma.checklist.update({where:{id},data:{status:target,startDate:null,dueDate:null,completedAt:null}}));}
  if(target===ChecklistStatus.DEFERRED){const updated=await prisma.checklist.update({where:{id},data:{status:ChecklistStatus.DEFERRED,startDate:null,dueDate:null,completedAt:null}});return res.json(updated);}
  if(target===ChecklistStatus.COMPLETED){const updated=await prisma.checklist.update({where:{id},data:{status:ChecklistStatus.COMPLETED,completedAt:new Date()}});await createNextOccurrence(id);return res.json(updated);}
  if((c.status===ChecklistStatus.OVERDUE||c.status===ChecklistStatus.DEFERRED||!c.startDate||!c.dueDate)&&target===ChecklistStatus.OPEN){
    if(!parsed.data.startDate||!parsed.data.dueDate)return res.status(409).json({error:"DATES_REQUIRED"});
    const startDate=new Date(parsed.data.startDate),dueDate=new Date(parsed.data.dueDate);
    if(dueDate<=startDate)return res.status(400).json({error:"Термін виконання має бути пізніше дати початку"});
    const updated=await prisma.checklist.update({where:{id},data:{status:ChecklistStatus.OPEN,startDate,dueDate,completedAt:null}});
    await refreshOneStatus(id); return res.json(updated);
  }
  if(!c.startDate||!c.dueDate)return res.status(409).json({error:"DATES_REQUIRED"});
  const updated=await prisma.checklist.update({where:{id},data:{status:target,completedAt:null}});res.json(updated);
});

app.patch("/api/items/:id",auth,async(req,res)=>{
  const parsed=z.object({status:z.nativeEnum(ItemStatus),blockedReason:z.string().optional(),comment:z.string().max(3000).optional()}).safeParse(req.body); if(!parsed.success)return res.status(400).json({error:"Некоректний статус"});
  if(parsed.data.status===ItemStatus.BLOCKED&&!parsed.data.blockedReason?.trim())return res.status(400).json({error:"Для невиконаного пункту потрібно вказати причину"});
  const id=routeParam(req.params.id); const item=await prisma.checklistItem.findUnique({where:{id},include:{checklist:true,attachments:true}}); if(!item)return res.status(404).json({error:"Не знайдено"});
  if(!(await userCanAccessChecklist(item.checklistId,req.user!)))return res.status(403).json({error:"Forbidden"});
  if(parsed.data.status===ItemStatus.DONE&&item.requiresPhoto&&item.attachments.length===0)return res.status(400).json({error:"Для цього пункту потрібно додати фото перед завершенням"});
  const completionTime = (parsed.data.status===ItemStatus.DONE||parsed.data.status===ItemStatus.CLOSED) ? (item.completedAt || new Date()) : null;
  const updated=await prisma.checklistItem.update({where:{id},data:{status:parsed.data.status,blockedReason:parsed.data.status===ItemStatus.BLOCKED||parsed.data.status===ItemStatus.CLOSED?parsed.data.blockedReason:null,comment:parsed.data.comment===undefined?undefined:parsed.data.comment,completedAt:completionTime,updatedById:req.user!.id}});
  await refreshOneStatus(item.checklistId); res.json(updated);
});

app.patch("/api/items/:id/comment",auth,async(req,res)=>{
  const parsed=z.object({comment:z.string().max(3000)}).safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Invalid comment"});
  const id=routeParam(req.params.id);
  const item=await prisma.checklistItem.findUnique({where:{id},select:{checklistId:true}});
  if(!item)return res.status(404).json({error:"Not found"});
  if(!(await userCanAccessChecklist(item.checklistId,req.user!)))return res.status(403).json({error:"Forbidden"});
  res.json(await prisma.checklistItem.update({where:{id},data:{comment:parsed.data.comment,updatedById:req.user!.id}}));
});

app.post("/api/items/:id/file",auth,upload.single("file"),async(req,res)=>{
  if(!req.file)return res.status(400).json({error:"Потрібно вибрати фото"});
  const id=routeParam(req.params.id); const item=await prisma.checklistItem.findUnique({where:{id},include:{checklist:true}}); if(!item)return res.status(404).json({error:"Не знайдено"});
  if(!(await userCanAccessChecklist(item.checklistId,req.user!)))return res.status(403).json({error:"Forbidden"});
  res.status(201).json(await prisma.attachment.create({data:{itemId:item.id,fileName:req.file.originalname,filePath:`/uploads/${req.file.filename}`,mimeType:req.file.mimetype}}));
});

app.post("/api/checklists/:id/files",auth,upload.single("file"),async(req,res)=>{
  const id=routeParam(req.params.id);
  const checklist=await prisma.checklist.findUnique({where:{id}});
  if(!checklist){if(req.file)fs.promises.unlink(req.file.path).catch(()=>{});return res.status(404).json({error:"Not found"});}
  if(!(await userCanAccessChecklist(id,req.user!))){if(req.file)fs.promises.unlink(req.file.path).catch(()=>{});return res.status(403).json({error:"Forbidden"});}
  if(!req.file)return res.status(400).json({error:"Choose a supported file"});
  res.status(201).json(await prisma.attachment.create({data:{checklistId:id,fileName:req.file.originalname,filePath:`/uploads/${req.file.filename}`,mimeType:req.file.mimetype}}));
});

app.delete("/api/checklists/:id/files/:fileId",auth,async(req,res)=>{
  const checklistId=routeParam(req.params.id);
  const fileId=routeParam(req.params.fileId);
  if(!(await userCanAccessChecklist(checklistId,req.user!)))return res.status(403).json({error:"Forbidden"});
  const attachment=await prisma.attachment.findFirst({where:{id:fileId,checklistId}});
  if(!attachment)return res.status(404).json({error:"File not found"});
  await prisma.attachment.delete({where:{id:fileId}});
  try{await fs.promises.unlink(path.join(uploadDir,path.basename(attachment.filePath)))}catch(err:any){if(err?.code!=="ENOENT")console.error("Failed to delete attachment",fileId,err)}
  res.json({ok:true});
});

app.post("/api/checklists/:id/task-state",auth,async(req,res)=>{
  const parsed=z.object({status:z.enum(["DONE","BLOCKED","CLOSED"]),comment:z.string().max(3000).optional()}).safeParse(req.body); if(!parsed.success)return res.status(400).json({error:"Некоректні дані"});
  const id=routeParam(req.params.id); const c=await prisma.checklist.findUnique({where:{id}}); if(!c||c.type!==WorkType.TASK)return res.status(404).json({error:"Завдання не знайдено"});
  if(!(await userCanAccessChecklist(id,req.user!)))return res.status(403).json({error:"Forbidden"});
  if(parsed.data.status!=="DONE"&&!parsed.data.comment?.trim())return res.status(400).json({error:"Вкажіть причину, чому завдання неможливо виконати"});
  const completed=parsed.data.status==="DONE",closed=parsed.data.status==="CLOSED";
  const updated=await prisma.checklist.update({where:{id},data:{status:completed||closed?ChecklistStatus.COMPLETED:ChecklistStatus.BLOCKED,completedAt:completed||closed?new Date():null,taskComment:completed?(parsed.data.comment?.trim()||null):null,taskBlockedReason:completed?null:parsed.data.comment!.trim()}});
  if(completed||closed)await createNextOccurrence(id); res.json(updated);
});

app.post("/api/checklists/:id/comments",auth,async(req,res)=>{
  const parsed=z.object({text:z.string().trim().min(1).max(2000)}).safeParse(req.body); if(!parsed.success)return res.status(400).json({error:"Коментар порожній"});
  const id=routeParam(req.params.id); const c=await prisma.checklist.findUnique({where:{id}}); if(!c)return res.status(404).json({error:"Не знайдено"});
  if(!(await userCanAccessChecklist(id,req.user!)))return res.status(403).json({error:"Forbidden"});
  res.status(201).json(await prisma.comment.create({data:{checklistId:id,authorId:req.user!.id,text:parsed.data.text},include:{author:{select:{id:true,name:true}}}}));
});

app.post("/api/checklists/:id/postpone",auth,async(req,res)=>{
  const parsed=z.object({reason:z.string().trim().min(3).max(2000),newDueDate:z.string().datetime().optional()}).safeParse(req.body); if(!parsed.success)return res.status(400).json({error:"Вкажіть причину відтермінування"});
  const id=routeParam(req.params.id); const c=await prisma.checklist.findUnique({where:{id},include:{assignments:{select:{userId:true}}}}); if(!c)return res.status(404).json({error:"Не знайдено"});
  if(!(await userCanAccessChecklist(id,req.user!)))return res.status(403).json({error:"Forbidden"});
  const creatorCanDirect=req.user!.role!==Role.EMPLOYEE&&c.createdById===req.user!.id;
  if(creatorCanDirect){
    if(!parsed.data.newDueDate)return res.status(400).json({error:"Вкажіть нову дату і час"});
    const newDate=new Date(parsed.data.newDueDate); if(c.dueDate&&newDate<=c.dueDate)return res.status(400).json({error:"Новий термін має бути пізніше поточного терміну"});
    const result=await prisma.$transaction(async tx=>{
      const request=await tx.postponeRequest.create({data:{checklistId:id,requesterId:req.user!.id,reason:parsed.data.reason,status:PostponeStatus.APPROVED,newDueDate:newDate,decisionNote:parsed.data.reason,decidedById:req.user!.id,decidedAt:new Date()}});
      await tx.checklist.update({where:{id},data:{dueDate:newDate,status:c.startDate&&isFutureStartDay(c.startDate)?ChecklistStatus.SCHEDULED:ChecklistStatus.OPEN}});
      await tx.comment.create({data:{checklistId:id,authorId:req.user!.id,text:`Було відтерміновано до ${formatUaDate(newDate)}. Коментар: ${parsed.data.reason}`}});
      return request;
    });
    const ids=c.assignments.length?c.assignments.map(a=>a.userId):[c.assigneeId];
    void notifyUsers(ids,`📅 CheckFlow: термін «${c.title}» змінено до ${formatUaDate(newDate)}. Коментар: ${parsed.data.reason}`);
    await refreshOneStatus(id); return res.status(201).json({direct:true,request:result});
  }
  if(await prisma.postponeRequest.findFirst({where:{checklistId:id,status:PostponeStatus.PENDING}}))return res.status(409).json({error:"Запит на відтермінування вже очікує рішення"});
  res.status(201).json({direct:false,request:await prisma.postponeRequest.create({data:{checklistId:id,requesterId:req.user!.id,reason:parsed.data.reason}})});
});

app.get("/api/postpone-requests",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const checklistWhere=await checklistWhereForUser(req.user!);
  const visible=await prisma.checklist.findMany({where:checklistWhere,select:{id:true}});
  res.json(await prisma.postponeRequest.findMany({where:{status:PostponeStatus.PENDING,checklistId:{in:visible.map(v=>v.id)}},include:{checklist:{include:{assignee:{select:{id:true,name:true,position:true}},assignments:{include:{user:{select:{id:true,name:true,position:true,username:true,role:true}}}}}},requester:{select:{id:true,name:true,position:true}}},orderBy:{createdAt:"asc"}}));
});

app.post("/api/postpone-requests/:id/decision",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const parsed=z.object({decision:z.enum(["APPROVED","REJECTED"]),newDueDate:z.string().datetime().optional(),note:z.string().max(2000).optional()}).safeParse(req.body); if(!parsed.success)return res.status(400).json({error:"Некоректні дані рішення"});
  if(parsed.data.decision==="APPROVED"&&!parsed.data.newDueDate)return res.status(400).json({error:"Для погодження потрібно вказати нову дату і час"});
  const id=routeParam(req.params.id); const request=await prisma.postponeRequest.findUnique({where:{id}}); if(!request||request.status!==PostponeStatus.PENDING)return res.status(404).json({error:"Активний запит не знайдено"});
  if(!(await userCanAccessChecklist(request.checklistId,req.user!)))return res.status(403).json({error:"Forbidden"});
  const approved=parsed.data.decision==="APPROVED";
  const result=await prisma.$transaction(async tx=>{
    const updated=await tx.postponeRequest.update({where:{id},data:{status:approved?PostponeStatus.APPROVED:PostponeStatus.REJECTED,newDueDate:approved?new Date(parsed.data.newDueDate!):null,decisionNote:parsed.data.note?.trim()||null,decidedById:req.user!.id,decidedAt:new Date()}});
    if(approved){
      const newDate=new Date(parsed.data.newDueDate!);
      const current=await tx.checklist.findUnique({where:{id:request.checklistId},select:{startDate:true}});
      await tx.checklist.update({where:{id:request.checklistId},data:{dueDate:newDate,status:current?.startDate&&isFutureStartDay(current.startDate)?ChecklistStatus.SCHEDULED:ChecklistStatus.OPEN}});
      const formatted=new Intl.DateTimeFormat("uk-UA",{day:"2-digit",month:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit",timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}).format(newDate);
      const note=parsed.data.note?.trim();
      await tx.comment.create({data:{checklistId:request.checklistId,authorId:req.user!.id,text:`Було відтерміновано до ${formatted}${note?`. Коментар: ${note}`:""}`}});
    }
    return updated;
  });
  const work=await prisma.checklist.findUnique({where:{id:request.checklistId},select:{title:true,dueDate:true}});
  const requester=await prisma.user.findUnique({where:{id:request.requesterId},select:{telegramChatId:true}});
  if(work&&requester?.telegramChatId){
    const text=approved?`✅ CheckFlow: відтермінування «${work.title}» погоджено. Новий термін: ${formatUaDate(work.dueDate)}${parsed.data.note?.trim()?`. Коментар: ${parsed.data.note.trim()}`:""}`:`❌ CheckFlow: відтермінування «${work.title}» не погоджено. Термін лишився ${formatUaDate(work.dueDate)}${parsed.data.note?.trim()?`. Коментар: ${parsed.data.note.trim()}`:""}`;
    void sendTelegram(requester.telegramChatId,text);
  }
  await refreshOneStatus(request.checklistId); res.json(result);
});


function rangeForPeriod(period:string,anchorText?:string){
  const anchor=anchorText&&/^\d{4}-\d{2}-\d{2}$/.test(anchorText)?new Date(anchorText+"T00:00:00"):anchorText?new Date(anchorText):new Date(); if(Number.isNaN(anchor.getTime()))return null;
  const start=new Date(anchor);start.setHours(0,0,0,0);
  if(period==="week")start.setDate(start.getDate()-(start.getDay()+6)%7);
  else if(period==="year")start.setMonth(0,1);
  else if(period==="month")start.setDate(1);
  const end=new Date(start);
  if(period==="day")end.setDate(end.getDate()+1);
  else if(period==="week")end.setDate(end.getDate()+7);
  else if(period==="year")end.setFullYear(end.getFullYear()+1);
  else end.setMonth(end.getMonth()+1);
  const boundaries=[start.getTime()]; let cursor=new Date(start);
  while(cursor<end){if(period==="day")cursor=new Date(cursor.getTime()+600000);else if(period==="year")cursor.setMonth(cursor.getMonth()+1);else cursor.setDate(cursor.getDate()+1);boundaries.push(Math.min(cursor.getTime(),end.getTime()));}
  return {start,end,boundaries};
}
function bucketKey(date:Date,period:string){
  if(period==="day")return new Intl.DateTimeFormat("uk-UA",{hour:"2-digit",minute:"2-digit",hour12:false,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}).format(date);
  if(period==="week")return new Intl.DateTimeFormat("uk-UA",{weekday:"short",day:"2-digit",month:"2-digit",timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}).format(date);
  if(period==="year")return new Intl.DateTimeFormat("uk-UA",{month:"short",timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}).format(date);
  return new Intl.DateTimeFormat("uk-UA",{day:"2-digit",month:"2-digit",timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}).format(date);
}
app.get("/api/efficiency",auth,async(req,res)=>{
  const period=["day","week","month","year"].includes(String(req.query.period))?String(req.query.period):"month"; const range=rangeForPeriod(period,typeof req.query.anchor==="string"?req.query.anchor:undefined);if(!range)return res.status(400).json({error:"Некоректний період"});
  const visible=await visibleUserIds(req.user!); let ids=visible===null?undefined:visible; const requested=typeof req.query.userId==="string"?req.query.userId:"";
  if(req.user!.role===Role.EMPLOYEE)ids=[req.user!.id]; else if(requested&&requested!=="ALL"){if(ids&&!ids.includes(requested))return res.status(403).json({error:"Forbidden"});ids=[requested]}
  const users=await prisma.user.findMany({where:{deletedAt:null,role:{in:[Role.EMPLOYEE,Role.MANAGER]},...executorWhere,...(ids?{id:{in:ids}}:{})},select:{id:true,name:true,position:true,role:true},orderBy:{name:"asc"}});
  const userIds=users.map(u=>u.id); const rows=await prisma.checklist.findMany({where:{assignments:{some:{userId:{in:userIds}}},OR:[{completedAt:{gte:range.start,lt:range.end}},{dueDate:{gte:range.start,lt:range.end}}]},select:{id:true,title:true,type:true,status:true,startDate:true,dueDate:true,completedAt:true,assignments:{select:{userId:true}}}});
  const summary=users.map(u=>{const mine=rows.filter(r=>r.assignments.some(a=>a.userId===u.id));const completed=mine.filter(r=>r.status===ChecklistStatus.COMPLETED&&r.completedAt);const overdue=mine.filter(r=>r.status===ChecklistStatus.OVERDUE);const durations=completed.filter(r=>r.startDate&&r.completedAt).map(r=>(r.completedAt!.getTime()-r.startDate!.getTime())/3600000);const onTime=completed.filter(r=>r.completedAt&&r.dueDate&&r.completedAt<=r.dueDate).length;return {...u,total:mine.length,completed:completed.length,overdue:overdue.length,onTimeRate:completed.length?Math.round(onTime/completed.length*100):0,completionRate:mine.length?Math.round(completed.length/mine.length*100):0,avgHours:durations.length?Math.round(durations.reduce((a,b)=>a+b,0)/durations.length*10)/10:0}});
  const allForTrend=rows; const map=new Map<string,{label:string;completed:number;overdue:number}>(); for(const r of allForTrend){const d=r.completedAt||r.dueDate;if(!d)continue;const label=bucketKey(d,period);const item=map.get(label)||{label,completed:0,overdue:0};if(r.status===ChecklistStatus.COMPLETED)item.completed++;if(r.status===ChecklistStatus.OVERDUE)item.overdue++;map.set(label,item)}
  const trend=period==="day"?Array.from({length:24},(_,hour)=>({label:`${String(hour).padStart(2,"0")}:00`,completed:0,overdue:0})): [...map.values()];
  if(period==="day"){
    for(const r of allForTrend){const date=r.status===ChecklistStatus.COMPLETED?r.completedAt:r.status===ChecklistStatus.OVERDUE?r.dueDate:null;if(!date)continue;const hour=Number(new Intl.DateTimeFormat("en-GB",{hour:"2-digit",hourCycle:"h23",timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}).format(date));if(Number.isInteger(hour)&&hour>=0&&hour<24){if(r.status===ChecklistStatus.COMPLETED)trend[hour].completed++;else if(r.status===ChecklistStatus.OVERDUE)trend[hour].overdue++;}}
  }
  res.json({period,start:range.start,end:range.end,boundaries:range.boundaries,serverNow:new Date().toISOString(),timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,summary,trend,timeline:rows.map(r=>({id:r.id,title:r.title,type:r.type,status:r.status,dueDate:r.dueDate,completedAt:r.completedAt}))});
});


const templateSchema=z.object({
  dateMode:z.enum(["DATED","DEFERRED","SCHEDULED"]).default("DATED"),
  taskCategoryId:z.string().min(1).nullable().optional(),
  customerId:z.string().min(1).nullable().optional(),
  name:z.string().trim().min(2).max(120),
  type:z.nativeEnum(WorkType),
  title:z.string().trim().min(3).max(200),
  description:z.string().optional(),
  recurrence:z.nativeEnum(Recurrence).default(Recurrence.NONE),
  recurrenceDays:z.number().int().min(1).max(365).nullable().optional(),
  assigneeIds:z.array(z.string().min(1)).max(50).default([]),
  items:z.array(z.object({title:z.string().trim().min(1),description:z.string().optional(),requiresPhoto:z.boolean().default(false)})).default([])
});

app.get("/api/templates",auth,allow(Role.ADMIN,Role.MANAGER),async(_req,res)=>{
  res.json(await prisma.workTemplate.findMany({include:{taskCategory:true,customer:{select:customerSelect}},orderBy:[{name:"asc"},{updatedAt:"desc"}]}));
});

app.post("/api/templates",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const parsed=templateSchema.safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Некоректні дані шаблону",details:parsed.error.flatten()});
  if(parsed.data.type===WorkType.CHECKLIST&&parsed.data.items.length<1)return res.status(400).json({error:"Шаблон чекліста повинен містити хоча б один пункт"});
  if(parsed.data.recurrence===Recurrence.CUSTOM_DAYS&&!parsed.data.recurrenceDays)return res.status(400).json({error:"Вкажіть кількість днів для повторення"});
  if(!await validTaskCategory(parsed.data.taskCategoryId))return res.status(400).json({error:"Invalid task category"});
  if(!await customerAllowed(req.user!,parsed.data.customerId))return res.status(403).json({error:"Forbidden customer"});
  if(parsed.data.assigneeIds.length&&!await assertAssignableUsers(req.user!,parsed.data.assigneeIds))return res.status(403).json({error:"Invalid assignee"});
  const {assigneeIds,items,...data}=parsed.data;
  res.status(201).json(await prisma.workTemplate.create({data:{...data,assigneeIds,items,createdById:req.user!.id}}));
});

app.patch("/api/templates/:id",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const id=routeParam(req.params.id);
  const existing=await prisma.workTemplate.findUnique({where:{id}});
  if(!existing)return res.status(404).json({error:"Шаблон не знайдено"});
  const parsed=templateSchema.partial().safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:"Некоректні дані шаблону",details:parsed.error.flatten()});
  const data=parsed.data;
  if(!await validTaskCategory(data.taskCategoryId))return res.status(400).json({error:"Invalid task category"});
  if(data.customerId!==existing.customerId&&!await customerAllowed(req.user!,data.customerId))return res.status(403).json({error:"Forbidden customer"});
  const type=data.type??existing.type;
  if(data.assigneeIds?.length&&!await assertAssignableUsers(req.user!,data.assigneeIds))return res.status(403).json({error:"Invalid assignee"});
  const currentItems=(existing.items as unknown as any[]);
  const items=(data.items??currentItems) as any[];
  if(type===WorkType.CHECKLIST&&items.length<1)return res.status(400).json({error:"Шаблон чекліста повинен містити хоча б один пункт"});
  const recurrence=data.recurrence??existing.recurrence; const recurrenceDays=data.recurrenceDays!==undefined?data.recurrenceDays:existing.recurrenceDays;
  if(recurrence===Recurrence.CUSTOM_DAYS&&!recurrenceDays)return res.status(400).json({error:"Вкажіть кількість днів для повторення"});
  res.json(await prisma.workTemplate.update({where:{id},data:{
    ...(data.dateMode!==undefined?{dateMode:data.dateMode}:{}),
    ...(data.taskCategoryId!==undefined?{taskCategoryId:data.taskCategoryId}:{}),
    ...(data.customerId!==undefined?{customerId:data.customerId}:{}),
    ...(data.name!==undefined?{name:data.name}:{}),
    ...(data.type!==undefined?{type:data.type}:{}),
    ...(data.title!==undefined?{title:data.title}:{}),
    ...(data.description!==undefined?{description:data.description}:{}),
    ...(data.recurrence!==undefined?{recurrence:data.recurrence}:{}),
    ...(data.recurrenceDays!==undefined?{recurrenceDays:data.recurrenceDays}:{}),
    ...(data.assigneeIds!==undefined?{assigneeIds:data.assigneeIds}:{}),
    ...(data.items!==undefined?{items:data.items}:{}),
  }}));
});

app.delete("/api/templates/:id",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const id=routeParam(req.params.id);
  const existing=await prisma.workTemplate.findUnique({where:{id},select:{id:true}});
  if(!existing)return res.status(404).json({error:"Шаблон не знайдено"});
  await prisma.workTemplate.delete({where:{id}});
  res.json({ok:true});
});

app.post("/api/templates/from-checklist/:id",auth,allow(Role.ADMIN,Role.MANAGER),async(req,res)=>{
  const id=routeParam(req.params.id);
  const c=await prisma.checklist.findUnique({where:{id},include:{items:true,assignments:true}});
  if(!c)return res.status(404).json({error:"Запис не знайдено"});
  if(!await canReadChecklist(id,req.user!))return res.status(403).json({error:"Forbidden"});
  const previousIds=c.assignments.length?c.assignments.map(a=>a.userId):[c.assigneeId];
  const eligible=await prisma.user.findMany({where:{id:{in:previousIds},active:true,deletedAt:null,loginDisabled:false,...executorWhere},select:{id:true}});
  const assigneeIds=previousIds.filter(id=>eligible.some(u=>u.id===id));
  const items=c.type===WorkType.CHECKLIST?c.items.map(i=>({title:i.title,description:i.description||"",requiresPhoto:i.requiresPhoto})):[];
  const name=(typeof req.body?.name==="string"&&req.body.name.trim())?req.body.name.trim():c.title;
  res.status(201).json(await prisma.workTemplate.create({data:{
    name,dateMode:c.status===ChecklistStatus.DEFERRED?"DEFERRED":c.status===ChecklistStatus.SCHEDULED&&!c.startDate?"SCHEDULED":"DATED",taskCategoryId:c.taskCategoryId,customerId:c.customerId,type:c.type,title:c.title,description:c.description,recurrence:c.recurrence,recurrenceDays:c.recurrenceDays,
    assigneeIds,items,createdById:req.user!.id
  }}));
});

app.use((err:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{console.error(err);res.status(500).json({error:"Internal server error"});});
ensureBootstrapUser().then(initializeExecutorFlags).then(ensureAssignments).then(ensurePostponeAuditComments).then(()=>{app.listen(port,"0.0.0.0",()=>console.log(`CheckFlow API v0.10.36 on :${port}`));void runDeadlineNotifications();setInterval(()=>void runDeadlineNotifications(),60*60*1000)}).catch(e=>{console.error(e);process.exit(1)});
