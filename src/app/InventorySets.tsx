"use client";

import {useState, type FormEvent} from "react";
import type {SupabaseClient} from "@supabase/supabase-js";

export type SetComponent = {component_id: string; quantity: number};
type Item = {
  id: string;
  name: string;
  sku: string | null;
  msrp: number | null;
  active: boolean;
  set_components?: SetComponent[];
};

export function CreateInventorySet({supabase, items, onCreated}: {
  supabase: SupabaseClient | null;
  items: Item[];
  onCreated: (id: string) => Promise<void>;
}) {
  const [components, setComponents] = useState<SetComponent[]>([]);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const setMsrp = components.reduce((total, part) => {
    const item = items.find(entry => entry.id === part.component_id);
    return total + Math.round(Number(item?.msrp || 0) * 100) * part.quantity;
  }, 0) / 100;
  const term = search.trim().toLowerCase();
  const matches = term ? items.filter(item =>
    item.active && !item.set_components?.length &&
    !components.some(part => part.component_id === item.id) &&
    `${item.sku ?? ""} ${item.name}`.toLowerCase().includes(term)
  ).slice(0, 15) : [];

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase || busy || components.length < 2) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setBusy(true);
    setMessage("");
    try {
      const {data, error} = await supabase.rpc("dp_create_inventory_set", {
        p_name: fields.get("name"),
        p_sku: fields.get("sku"),
        p_dimensions: fields.get("dimensions"),
        p_location: fields.get("location"),
        p_msrp: setMsrp,
        p_components: components,
      });
      if (error) {
        setMessage(error.message);
        return;
      }
      form.reset();
      setComponents([]);
      setSearch("");
      setMessage("Inventory set created.");
      await onCreated(data);
    } finally {
      setBusy(false);
    }
  }

  return <details className="inventory-subpanel" style={{marginBottom:12}}>
    <summary>Create Inventory Set</summary>
    <form onSubmit={event => void create(event)} style={{paddingTop:12}}>
      <fieldset disabled={busy} style={{border:0,padding:0,margin:0}}>
        <div className="form-grid">
          <label>Set name <input name="name" required /></label>
          <label>Set SKU <input name="sku" /></label>
          <label>Overall dimensions <input name="dimensions" /></label>
          <label>Showroom location <input name="location" /></label>
          <label>Set MSRP <output>{setMsrp.toLocaleString("en-US", {style:"currency",currency:"USD"})}</output></label>
        </div>

        <label>Find component by SKU or name <input value={search} onChange={event => setSearch(event.target.value)} /></label>
        {term && <ul>
          {matches.map(item => <li key={item.id}>
            <button type="button" className="inventory-export-button" onClick={() => {
              setComponents(current => [...current, {component_id:item.id, quantity:1}]);
              setSearch("");
            }}>{item.sku ? `${item.sku} · ` : ""}{item.name}</button>
          </li>)}
          {!matches.length && <li>No matching components.</li>}
        </ul>}
        <ul>
          {components.map(part => {
            const item = items.find(entry => entry.id === part.component_id);
            return <li key={part.component_id}>
              <label>{item?.name} {item?.sku && `(${item.sku})`} · Quantity per set{" "}
                <input type="number" min="1" max="999" step="1" required value={part.quantity || ""}
                  style={{width:80}} onChange={event => {
                    const quantity = Number(event.target.value);
                    setComponents(current => current.map(entry =>
                      entry.component_id === part.component_id ? {...entry, quantity} : entry));
                  }}/>
              </label>{" "}
              <button type="button" className="inventory-export-button"
                onClick={() => setComponents(current => current.filter(entry => entry.component_id !== part.component_id))}>
                Remove
              </button>
            </li>;
          })}
        </ul>
        {components.length < 2 && <p>Choose at least two distinct component SKUs.</p>}
        <button type="submit" className="page-primary" disabled={components.length < 2}>
          {busy ? "Creating…" : "Create set"}
        </button>
      </fieldset>
      {message && <p role="status">{message}</p>}
    </form>
  </details>;
}

export function InventorySetStock({supabase, item, items, available, assembled, onChanged}: {
  supabase: SupabaseClient | null;
  item: Item;
  items: Item[];
  available: number;
  assembled: number;
  onChanged: () => Promise<void>;
}) {
  const [units, setUnits] = useState("1");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function transfer(direction: number) {
    if (!supabase || busy) return;
    const quantity = Number(units);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
      setMessage("Enter a whole-number quantity from 1 to 1,000.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const {error} = await supabase.rpc("dp_transfer_inventory_set", {
        p_set_id:item.id,
        p_units:direction * quantity,
      });
      if (error) {
        setMessage(error.message);
        return;
      }
      await onChanged();
      setMessage(direction > 0 ? "Stock moved into assembled sets." : "Components returned to loose stock.");
    } finally {
      setBusy(false);
    }
  }

  async function unlink() {
    if (!supabase || busy) return;
    if (!window.confirm("Return all assembled components to individual stock and retire this set? Its printed tag will stop opening the tear sheet.")) return;
    setBusy(true);
    setMessage("");
    try {
      const {error} = await supabase.rpc("dp_unlink_inventory_set", {p_set_id:item.id});
      if (error) {
        setMessage(error.message);
        return;
      }
      await onChanged();
      setMessage("Set unlinked. Its components are available as individual stock.");
    } finally {
      setBusy(false);
    }
  }

  return <section className="inventory-subpanel">
    <h3>Inventory Set</h3>
    <p>{assembled} assembled · {available} sellable including loose components</p>
    <ul>{item.set_components?.map(part => {
      const component = items.find(entry => entry.id === part.component_id);
      return <li key={part.component_id}>{part.quantity} × {component?.name}
        {component?.sku && ` (${component.sku})`}</li>;
    })}</ul>
    <label>Number of sets <input type="number" min="1" max="1000" step="1" style={{width:80}}
      value={units} onChange={event => setUnits(event.target.value)} /></label>{" "}
    <button type="button" className="inventory-export-button"
      disabled={busy || !item.active || available === 0} onClick={() => void transfer(1)}>Assemble</button>{" "}
    <button type="button" className="inventory-export-button"
      disabled={busy || assembled === 0} onClick={() => void transfer(-1)}>Break apart</button>{" "}
    <button type="button" className="inventory-export-button"
      disabled={busy || (!item.active && assembled === 0)} onClick={() => void unlink()}>Unlink set</button>
    {message && <p role="status">{message}</p>}
  </section>;
}
