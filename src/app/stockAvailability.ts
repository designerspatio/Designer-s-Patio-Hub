import { GENEVA_ACCOUNT_ID } from "./quoteFinancialAccess";
import { remainingForLine, type StockOrder, type StockOrderReceived } from "./stockOrders";

const inventoryAccounts = new Set([
  GENEVA_ACCOUNT_ID,
  "1e670fd1-6576-4d63-a8d4-d828c8a98025", // Joey
  "f6d8dcdf-1c10-4a81-a0e0-b76559864b6a", // Shawna
]);

export function canAccessInventory(profile: { id: string; active: boolean } | null, user?: { id: string }) {
  return !!(profile?.active && user && profile.id === user.id && inventoryAccounts.has(user.id));
}

export function incomingStockByItem(orders: StockOrder[], received: StockOrderReceived) {
  const incoming: Record<string, number> = {};
  for (const order of orders) {
    if (order.status === "Draft" || order.status === "Cancelled") continue;
    for (const line of order.lines) {
      const remaining = remainingForLine(line, received);
      if (remaining > 0) {
        incoming[line.inventory_item_id] = (incoming[line.inventory_item_id] ?? 0) + remaining;
      }
    }
  }
  return incoming;
}

export function stockStatus(onHand: number, onOrder: number) {
  if (onHand > 0) return "On Hand";
  if (onOrder > 0) return "On Order";
  return "No Stock";
}
