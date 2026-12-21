import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WaveClient } from '../client/index.js';
import { jsonResult } from './_helpers.js';
import { ACCOUNT_IDS_QUERY } from './_queries.js';
import { CREATE_ACCOUNT_MUTATION } from './_mutations.js';
import { requireDidSucceed, type WaveInputError } from '../client/errors.js';
import { shapeAccount } from './_shape.js';

const AccountType = z.enum(['income', 'expense', 'asset', 'liability', 'equity']);

export function registerAccountTools(server: McpServer, client: WaveClient): void {
  server.registerTool(
    'wave_list_accounts',
    {
      title: 'List Wave chart-of-accounts entries',
      description:
        'Lists the chart of accounts. Each has its integer `id` and the GraphQL `relayId` (null for archived accounts) that transaction tools also accept. Accounts with `is_payment: true` (bank accounts, "Cash on Hand", "Wave Payments") are what wave_record_invoice_payment takes as `paymentAccountId`; accounts with `account_type: "income"` are what products and invoice lines take as `incomeAccountId`.',
      inputSchema: {
        businessId: z.uuid().optional(),
        activeOnly: z.boolean().default(true).describe('Leave out archived accounts.'),
        accountType: AccountType.optional().describe('Only return accounts of this type.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ businessId, activeOnly, accountType }) => {
      const id = client.businessId(businessId);
      const raw = await client.rest.get<unknown>(`/businesses/${id}/accounts/`, { active_only: activeOnly });
      const relayIds = await accountRelayIdsByClassic(client, businessId);
      const shaped = (Array.isArray(raw) ? raw : []).map(shapeAccount);
      const nameCount = new Map<string, number>();
      for (const n of relayIds.nodes) nameCount.set(n.name, (nameCount.get(n.name) ?? 0) + 1);
      const accounts = shaped
        .filter((a) => accountType === undefined || a.account_type === accountType)
        .map((a) => {
          let relayId = a.id === null ? null : relayIds.byClassic.get(a.id) ?? null;
          // System accounts carry no classicId; a unique name still identifies them.
          if (relayId === null && a.name !== null && nameCount.get(a.name) === 1) relayId = relayIds.nodes.find((n) => n.name === a.name && n.classicId === null)?.id ?? null;
          return { ...a, relayId };
        });
      return jsonResult({ accounts });
    },
  );
  server.registerTool(
    'wave_create_account',
    {
      title: 'Add a Wave chart-of-accounts entry',
      description:
        "Adds an account to the chart of accounts, e.g. an expense account to categorise transactions to. Wave can archive accounts but not always delete them, so confirm the name and subtype with the user first, and check wave_list_accounts for an existing one.",
      inputSchema: {
        businessId: z.uuid().optional(),
        name: z.string().min(1).max(255),
        subtype: z.string().regex(/^[A-Z_]+$/).default('EXPENSE').describe("Wave's account subtype, e.g. EXPENSE (operating expense) or COST_OF_GOODS_SOLD."),
        description: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const input: Record<string, unknown> = { businessId: client.businessGlobalId(args.businessId), name: args.name, subtype: args.subtype };
      if (args.description !== undefined) input['description'] = args.description;
      const data = await client.gql.execute<{ accountCreate: { didSucceed: boolean; inputErrors?: ReadonlyArray<WaveInputError> | null; account?: { id: string; classicId: string | null; name: string; description: string | null; subtype: { value: string } | null } | null } }>({
        operationName: 'CreateAccount',
        query: CREATE_ACCOUNT_MUTATION,
        variables: { input },
      });
      const a = requireDidSucceed('CreateAccount', data.accountCreate).account;
      return jsonResult({ account: a ? { id: a.classicId === null ? null : Number(a.classicId), relayId: a.id, name: a.name, description: a.description, subtype: a.subtype?.value ?? null } : null });
    },
  );
}

interface AccountIdNode { id: string; classicId: string | null; name: string }

/** Relay ids for the business's active accounts, keyed by REST (classic) id. Never throws: a failed lookup only leaves `relayId` null. */
async function accountRelayIdsByClassic(client: WaveClient, businessId: string | undefined): Promise<{ byClassic: Map<number, string>; nodes: AccountIdNode[] }> {
  try {
    const data = await client.gql.execute<{ business: { accounts: { edges: ReadonlyArray<{ node: AccountIdNode }> } } }>({
      operationName: 'ListAccountIds',
      query: ACCOUNT_IDS_QUERY,
      variables: { businessId: client.businessGlobalId(businessId) },
    });
    const nodes = data?.business?.accounts?.edges?.map((e) => e.node) ?? [];
    const byClassic = new Map<number, string>();
    for (const n of nodes) if (n.classicId !== null) byClassic.set(Number(n.classicId), n.id);
    return { byClassic, nodes };
  } catch {
    return { byClassic: new Map(), nodes: [] };
  }
}
