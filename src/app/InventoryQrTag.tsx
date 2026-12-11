"use client";

import {QRCodeSVG} from "qrcode.react";
import {useRef, useState} from "react";
import {DP_PDF_LOGO_DATA_URL} from "./PdfBranding";

export type QrItem = {id:string; name:string; sku?:string|null; msrp:number; dimensions?:string|null; quantity_on_hand?:number};
export type TagQueueEntry = {item: QrItem; copies: number};

export const publicInventoryUrl = (id: string) => `https://designer-s-patio-hub.vercel.app/i/${encodeURIComponent(id)}`;

const maxCopies = 200;
const copiesInRange = (value: number) => Math.max(1, Math.min(maxCopies, Math.trunc(value) || 1));
const tagsPerPage = 6;

function printTags(entries: {tag: Element; copies: number}[]) {
  const popup = window.open("", "_blank", "width=860,height=800");
  if (!popup) {
    window.alert("Allow popups to print inventory tags.");
    return;
  }
  const doc = popup.document;
  doc.title = "Inventory tags";
  const style = doc.createElement("style");
  style.textContent = `
    @page { size: letter portrait; margin: .25in; }
    body { margin: 0; font-family: Arial, sans-serif; text-align: center; }
    .sheet {
      display: grid;
      grid-template-columns: repeat(3, 230px);
      justify-content: center;
      gap: .125in;
      break-inside: avoid;
    }
    .sheet + .sheet { break-before: page; }
    .tag { box-sizing: border-box; min-height: 3.6in; }
    .tag svg { flex: none; }
    .item { font-size: 13px; overflow-wrap: anywhere; }
    .sku { overflow-wrap: anywhere; }
  `;
  doc.head.appendChild(style);

  let count = 0;
  let sheet: HTMLElement | undefined;
  for (const {tag, copies} of entries) {
    for (let copy = 0; copy < copies; copy++) {
      if (count % tagsPerPage === 0) {
        sheet = doc.createElement("section");
        sheet.className = "sheet";
        doc.body.appendChild(sheet);
      }
      sheet!.appendChild(doc.importNode(tag, true));
      count++;
    }
  }
  void Promise.all(Array.from(doc.images, image => image.decode().catch(() => undefined))).then(() => {
    if (!popup.closed) {
      popup.focus();
      popup.print();
    }
  });
}

function TagArtwork({item}: {item: QrItem}) {
  return <div className="tag" style={{display:"flex",flexDirection:"column",alignItems:"center",gap:8,border:"1px solid #d5e1eb",borderRadius:9,padding:12,background:"white",color:"#14233c",width:230}}>
    <img src={DP_PDF_LOGO_DATA_URL} alt="Designer's Patio" style={{maxWidth:180,maxHeight:75,objectFit:"contain"}}/>
    <QRCodeSVG value={publicInventoryUrl(item.id)} size={150} marginSize={2} level="M" />
    <div className="item" style={{fontWeight:700,textAlign:"center"}}>{item.name}</div>
    <div className="sku" style={{fontSize:11}}>{item.sku || ""}</div>
    <div className="msrp" style={{fontWeight:800,fontSize:20}}>MSRP ${Number(item.msrp||0).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2})}</div>
  </div>;
}

export function InventoryTagPrintQueue({entries, onChange}: {
  entries: TagQueueEntry[];
  onChange: (entries: TagQueueEntry[]) => void;
}) {
  const artwork = useRef<HTMLDivElement>(null);
  const total = entries.reduce((sum, entry) => sum + entry.copies, 0);
  return <details className="inventory-subpanel" style={{marginBottom:12}}>
    <summary>Tag Print Queue ({total})</summary>
    {total === 0 ? <p>Open an item and select Add to Print Queue.</p> : <>
      <ul>
        {entries.map(({item, copies}) => <li key={item.id}>
          <label>
            {item.name}{item.sku ? ` (${item.sku})` : ""}{" "}
            <input type="number" min={1} max={maxCopies} value={copies} style={{width:75}}
              aria-label={`Number of tags for ${item.name}`}
              onChange={event => {
                const updatedCopies = copiesInRange(Number(event.target.value));
                onChange(entries.map(entry => entry.item.id === item.id ? {...entry, copies: updatedCopies} : entry));
              }}/>
          </label>{" "}
          <button type="button" className="inventory-export-button"
            aria-label={`Remove ${item.name} from print queue`}
            onClick={() => onChange(entries.filter(entry => entry.item.id !== item.id))}>Remove</button>
        </li>)}
      </ul>
      <div style={{display:"flex",flexWrap:"wrap",alignItems:"center",gap:8}}>
        <button type="button" className="inventory-export-button" onClick={() => {
          const tags = artwork.current?.children;
          if (tags?.length === entries.length) {
            printTags(entries.map(({copies}, index) => ({tag: tags[index], copies})));
          }
        }}>Print {total} {total === 1 ? "tag" : "tags"}</button>
        <button type="button" className="inventory-export-button" onClick={() => onChange([])}>Clear queue</button>
        <span>{Math.ceil(total / tagsPerPage)} letter {total <= tagsPerPage ? "sheet" : "sheets"} at 100% scale</span>
      </div>
      <div hidden ref={artwork}>
        {entries.map(({item}) => <TagArtwork key={item.id} item={item}/>)}
      </div>
    </>}
  </details>;
}

export default function InventoryQrTag({item, onQueue}: {
  item: QrItem;
  onQueue: (entry: TagQueueEntry) => void;
}) {
  const [copies, setCopies] = useState(copiesInRange(item.quantity_on_hand || 1));
  const [queued, setQueued] = useState(false);
  const artwork = useRef<HTMLDivElement>(null);
  return <div style={{display:"grid",gap:10,justifyItems:"start"}}>
    <div ref={artwork}><TagArtwork item={item}/></div>
    <label style={{display:"flex",alignItems:"center",gap:8}}>
      Number of tags
      <input type="number" min={1} max={maxCopies} value={copies} style={{width:75}}
        onChange={event => {
          setCopies(copiesInRange(Number(event.target.value)));
          setQueued(false);
        }}/>
    </label>
    <div style={{display:"flex",flexWrap:"wrap",gap:8}}>
      <button type="button" className="inventory-export-button" onClick={() => {
        onQueue({item, copies});
        setQueued(true);
      }}>Add to Print Queue</button>
      <button type="button" className="inventory-export-button" onClick={() => {
        const tag = artwork.current?.firstElementChild;
        if (tag) printTags([{tag, copies}]);
      }}>Print {copies} {copies === 1 ? "tag" : "tags"} now</button>
    </div>
    {queued && <span role="status">Added to the Tag Print Queue.</span>}
    <a href={publicInventoryUrl(item.id)} target="_blank" rel="noopener noreferrer">Preview customer tear sheet</a>
  </div>;
}
