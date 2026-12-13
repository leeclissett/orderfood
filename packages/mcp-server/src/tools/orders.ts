import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getClient } from '../config.js';

const platformSchema = z.enum(['ubereats', 'thuisbezorgd']);
function errorResponse(e: unknown) {
  const err = e as { message?: string; code?: string };
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: err.message ?? String(e), code: err.code ?? 'UNKNOWN' }) }], isError: true };
}

export function registerOrderTools(server: McpServer): void {
  server.tool(
    'prepare_order',
    'Get the current cart ready to order: sets the delivery address, name, phone number and an as-soon-as-possible delivery time on the checkout, then returns the items, the total in cents, where it would be delivered and any problems. It pays nothing and orders nothing.',
    {
      platform: platformSchema,
      address_id: z.string().describe('Address ID from get_saved_addresses'),
      debug: z.boolean().optional().describe('Also return the raw checkout and payment options. For development.'),
    },
    async ({ platform, address_id, debug }) => {
      try {
        const client = getClient(platform);
        if (!client.prepareOrder) throw new Error(`${platform} does not support prepare_order`);
        const result = await client.prepareOrder(address_id, debug ?? false);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (e: unknown) { return errorResponse(e); }
    },
  );

  server.tool(
    'place_order',
    'Place the current cart as a delivery order to the specified address using the specified payment method. Returns the created order.',
    {
      platform: platformSchema,
      address_id: z.string().describe('Address ID from get_saved_addresses, or a free-form address string'),
      payment_method_id: z.string().describe('Payment method UUID from get_payment_methods'),
    },
    async ({ platform, address_id, payment_method_id }) => {
      try {
        const result = await getClient(platform).placeOrder(address_id, payment_method_id);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (e: unknown) { return errorResponse(e); }
    },
  );

  server.tool(
    'track_order',
    'Get the current delivery status of an order.',
    { platform: platformSchema, order_id: z.string() },
    async ({ platform, order_id }) => {
      try {
        const result = await getClient(platform).trackOrder(order_id);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (e: unknown) { return errorResponse(e); }
    },
  );

  server.tool(
    'get_order_history',
    'Retrieve past orders for the authenticated account on the specified platform.',
    {
      platform: platformSchema,
      limit: z.number().int().min(1).max(50).optional().default(10),
    },
    async ({ platform, limit }) => {
      try {
        const result = await getClient(platform).getOrderHistory(limit);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (e: unknown) { return errorResponse(e); }
    },
  );

}
