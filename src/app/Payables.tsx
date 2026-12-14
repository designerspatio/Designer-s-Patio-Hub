"use client";
import {useState,useEffect} from "react";
import type {SupabaseClient} from "@supabase/supabase-js";

export const nonCash=(method?:string|null)=>["Account Credit","Vendor Credit","Payment Discount"].includes(method||"");
const dollars=(n:number)=>n.toLocaleString("en-US",{style:"currency",currency:"USD"});
export const localDay=()=>new Intl.DateTimeFormat("sv-SE",{timeZone:"America/Chicago"}).format(new Date());
export function offset(date:string,days:number){
 if(!date||!Number.isInteger(days)||days<0||days>999)return "";
 const d=new Date(date+"T12:00:00Z");
 if(!Number.isFinite(d.valueOf()))return "";
 d.setUTCDate(d.getUTCDate()+days);
 return d.toISOString().slice(0,10);
}
export function termsInfo(raw:string|null|undefined,date:string){
 const text=(raw||"").trim().toUpperCase().replace(/\s+/g," ");
 const match=text.match(/^(?:(\d+(?:\.\d{1,3})?)\s*%?\s*(?:\/|IN | )\s*(\d{1,3})\s*(?:DAYS?)?\s*[,;]?\s*)?(?:NET|N\/)\s*(\d{1,3})(?: DAYS?)?$/);
 const receipt=/^(DUE (ON|UPON) RECEIPT|COD|DUE NOW)$/.test(text);
 const due=match?offset(date,Number(match[3])):receipt?date:"";
 const pct=Number(match?.[1]||0);
 const deadline=pct>0&&pct<100&&Number(match?.[2])<=Number(match?.[3])?offset(date,Number(match?.[2])):"";
 return {due,deadline,pct:deadline?pct:0};
}
export function discountFor(base:number,pct:number){
 const cents=Math.round(base*100);
 const saved=Math.floor((cents*Math.round(pct*1000)+50000)/100000);
 return {saved:saved/100,net:(cents-saved)/100};
}
type Vendor={id:string;name:string};
type Bill={id:string;invoice_number:number;vendor_invoice_number:string|null;manufacturer_id:string|null;invoice_date:string|null;due_date:string|null;payment_terms?:string|null;total_amount:number;status:string};
type Entry={vendor_credit_id?:string|null;amount:number};
type Credit={id:string;manufacturer_id:string;reference:string;amount:number;credit_date:string;notes:string|null};
const panel={background:"#f4f8fc",border:"1px solid #d3e2ef",borderRadius:12,padding:14,margin:"14px 0",color:"#173b56",fontSize:13};
const flex={display:"flex",gap:10,alignItems:"center",flexWrap:"wrap" as const};
const control={border:"1px solid #b8ccdb",borderRadius:7,padding:"8px 10px",background:"white",color:"#173b56",maxWidth:"100%"};
const action={...control,cursor:"pointer",fontWeight:650};
export function Alerts({db,user,bills,totals,vendors,open}:{db:SupabaseClient|null;user:string;bills:Bill[];totals:Record<string,number>;vendors:Vendor[];open:(bill:Bill)=>void}){
 const [days,setDays]=useState(7),[enabled,setEnabled]=useState(true),[ready,setReady]=useState(false),[msg,setMsg]=useState(""),[today,setToday]=useState(localDay);
 useEffect(()=>{
  if(!db)return;
  let live=true;
  db.from("ap_reminder_settings").select("lead_days,enabled").eq("user_id",user).maybeSingle().then(({data,error})=>{
   if(!live)return;
   if(error)setMsg(error.message);
   else {setDays(data?.lead_days??7);setEnabled(data?.enabled??true);setReady(true);}
  });
  const timer=setInterval(()=>setToday(localDay()),60000);
  return ()=>{live=false;clearInterval(timer)};
 },[db,user]);
 async function save(next:boolean,n:number){
  if(!db||!ready)return;
  setReady(false);setMsg("Saving…");
  const {error}=await db.from("ap_reminder_settings").upsert({user_id:user,lead_days:n,enabled:next});
  if(!error){setDays(n);setEnabled(next)}
  setMsg(error?error.message:"Saved for your account");setReady(true);
 }
 const through=offset(today,days);
 const rows=bills.flatMap(b=>{
  const balance=Math.round((Number(b.total_amount)-(totals[b.id]||0))*100)/100;
  if(!enabled||balance<=0||!["Open","Approved"].includes(b.status))return [];
  const info=termsInfo(b.payment_terms,b.invoice_date||"");
  const cutoff=info.deadline>=today&&info.deadline<=through?info.deadline:"";
  const due=b.due_date||"";
  if(due>through&&!cutoff)return [];
  const label=!due?"No due date":due<today?"Overdue · "+due:due===today?"Due today":"Due "+due;
  return [{b,balance,label,cutoff,rate:info.pct,sort:[due,cutoff].filter(Boolean).sort()[0]||"9999"}];
 }).sort((a,b)=>a.sort.localeCompare(b.sort));
 return <section style={panel}>
  <div style={flex}><strong>Bill reminders {enabled?"("+rows.length+")":""}</strong>
   <label><input type="checkbox" disabled={!ready} checked={enabled} onChange={e=>void save(e.target.checked,days)}/> Show in Hub</label>
   <select aria-label="Remind me before payment deadlines" style={control} disabled={!ready||!enabled} value={days} onChange={e=>void save(true,Number(e.target.value))}>
    {[0,1,2,3,5,7,10,14,21,30,45,60,90].map(n=><option key={n} value={n}>{n?n+" day"+(n===1?"":"s")+" ahead":"On the due date"}</option>)}
   </select><small role="status">{msg||"Your settings · includes discount deadlines and overdue bills"}</small>
  </div>
  {enabled&&ready&&!rows.length&&<p>No bills need attention in this period.</p>}
  <div style={{maxHeight:260,overflow:"auto"}}>{rows.map(({b,balance,label,cutoff,rate})=><button type="button" key={b.id} style={{...action,...flex,width:"100%",marginTop:6,textAlign:"left"}} onClick={()=>open(b)}>
   <span>{vendors.find(v=>v.id===b.manufacturer_id)?.name} · #{b.vendor_invoice_number||b.invoice_number}</span>
   <span style={{color:b.due_date&&b.due_date<=today?"#a22732":"#245e8a"}}>{label}</span>
   {cutoff&&<span style={{color:"#086555"}}>{rate}% discount ends {cutoff}</span>}
   <strong style={{marginLeft:"auto"}}>{dollars(balance)} ›</strong>
  </button>)}</div>
 </section>;
}

export function VendorCredits({db,vendors,entries,bill,balance=0,refresh}:{db:SupabaseClient|null;vendors:Vendor[];entries:Entry[];bill?:Bill;balance?:number;refresh:()=>Promise<void>}){
 const [credits,setCredits]=useState<Credit[]>([]),[vendor,setVendor]=useState(bill?.manufacturer_id||"");
 const [ref,setRef]=useState(""),[date,setDate]=useState(localDay),[amount,setAmount]=useState(""),[note,setNote]=useState("");
 const [id,setId]=useState(""),[apply,setApply]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
 const [version,setVersion]=useState(0);
 useEffect(()=>{
  if(!db)return;
  let live=true;
  void (async()=>{
   const all:Credit[]=[];
   for(let i=0;;i+=500){
    const {data,error}=await db.from("vendor_credits").select("id,manufacturer_id,reference,amount,credit_date,notes").order("credit_date",{ascending:false}).order("id").range(i,i+499);
    if(!live)return;
    if(error){setError(error.message);return}
    all.push(...data);
    if(data.length<500)break;
   }
   setCredits(all);
  })();
  return ()=>{live=false};
 },[db,version,entries]);
 const used:Record<string,number>={};
 for(const e of entries)if(e.vendor_credit_id)used[e.vendor_credit_id]=(used[e.vendor_credit_id]||0)+Math.round(Number(e.amount)*100);
 const list=credits.filter(c=>!vendor||c.manufacturer_id===vendor).map(c=>({...c,left:(Math.round(Number(c.amount)*100)-(used[c.id]||0))/100}));
 const selected=list.find(c=>c.id===id);
 async function run(kind:"add"|"apply"|"remove",row?:Credit){
  if(!db||busy)return;
  const value=Number(kind==="add"?amount:apply);
  if(kind!=="remove"&&(!vendor||!date||!Number.isFinite(value)||value<=0||Math.abs(value*100-Math.round(value*100))>0.00001)){setError("Select a vendor, date and positive amount with up to two decimals.");return}
  if(kind==="add"&&!ref.trim()){setError("Enter a credit memo number or unique reference.");return}
  if(kind==="apply"&&(!bill||!selected||value>Math.min(selected.left,balance)+0.00001)){setError("Check the available credit and bill balance.");return}
  if(kind==="remove"&&!window.confirm("Delete this unused credit memo?"))return;
  setBusy(true);setError("");
  try{
   const {error}=kind==="add"?await db.from("vendor_credits").insert({manufacturer_id:vendor,reference:ref.trim(),credit_date:date,amount:value,notes:note.trim()||null})
    :kind==="remove"?await db.from("vendor_credits").delete().eq("id",row!.id)
    :await db.from("vendor_payments").insert({vendor_invoice_id:bill!.id,vendor_credit_id:id,payment_method:"Vendor Credit",payment_date:date,amount:value,created_by:(await db.auth.getUser()).data.user?.id});
   if(error){setError(error.code==="23505"?"This vendor already has that credit reference.":error.message);return}
   setRef("");setNote("");setAmount("");setApply("");setId("");setDate(localDay());setVersion(v=>v+1);
   if(kind==="apply")await refresh();
  }finally{setBusy(false)}
 }
 return <details style={panel} open={bill&&list.some(c=>c.left>0)?true:undefined}>
  <summary style={{cursor:"pointer",fontWeight:700}}>Vendor credits · {dollars(list.reduce((sum,c)=>sum+c.left,0))} available</summary>
  <p>General credit memos only. Manage warranty credits in Claims. Apply credits before entering the payment. Record credits and discounts separately in QuickBooks.</p>
  {!bill&&<select style={control} aria-label="Credit vendor" value={vendor} onChange={e=>setVendor(e.target.value)}><option value="">All vendors</option>{vendors.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</select>}
  <div style={{maxHeight:210,overflow:"auto"}}>{list.filter(c=>!bill||c.left>0).map(c=><div key={c.id} style={{...flex,padding:"8px 0",borderBottom:"1px solid #d9e5ef"}}>
   <strong>{vendors.find(v=>v.id===c.manufacturer_id)?.name} · {c.reference}</strong> {c.credit_date} · {dollars(c.left)} left of {dollars(Number(c.amount))} {c.notes}
   {bill&&balance>0&&<button type="button" style={action} onClick={()=>{setId(c.id);setApply(Math.min(c.left,balance).toFixed(2));setDate(localDay())}}>Use credit</button>}
   {!bill&&!used[c.id]&&<button type="button" disabled={busy} style={action} onClick={()=>void run("remove",c)}>Delete unused</button>}
  </div>)}</div>
  {selected&&bill?<div style={{...flex,marginTop:10}}>
   <strong>Apply {selected.reference}</strong>
   <input style={control} type="date" aria-label="Application date" value={date} onChange={e=>setDate(e.target.value)}/>
   <input style={control} aria-label="Credit to apply" inputMode="decimal" value={apply} onChange={e=>setApply(e.target.value)}/>
   <button type="button" style={action} disabled={busy} onClick={()=>void run("apply")}>Apply to bill</button>
   <button type="button" style={action} onClick={()=>setId("")}>Cancel</button>
  </div>:<div style={{...flex,marginTop:10}}>
   <strong>New credit</strong>
   <input style={control} type="date" aria-label="Credit date" value={date} onChange={e=>setDate(e.target.value)}/>
   <input style={control} aria-label="Memo number" placeholder="Credit memo #" value={ref} onChange={e=>setRef(e.target.value)}/>
   <input style={control} aria-label="Credit amount" placeholder="Amount" inputMode="decimal" value={amount} onChange={e=>setAmount(e.target.value)}/>
   <input style={control} aria-label="Credit notes" placeholder="Notes" value={note} onChange={e=>setNote(e.target.value)}/>
   <button style={action} type="button" disabled={busy} onClick={()=>void run("add")}>Save credit</button>
  </div>}
  {error&&<p role="alert">{error}</p>}
 </details>
}
