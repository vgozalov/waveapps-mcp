import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WaveClient } from '../client/index.js';
import { requireDidSucceed, type WaveInputError } from '../client/errors.js';
import { toCompositeGlobalId } from '../client/ids.js';
import { ACCOUNT_IDS_QUERY, GET_TRANSACTION_QUERY, LIST_TRANSACTIONS_QUERY } from './_queries.js';
import { CREATE_TRANSACTION_MUTATION, DELETE_TRANSACTION_MUTATION, PATCH_TRANSACTION_MUTATION } from './_mutations.js';
import { flattenConnection, jsonResult } from './_helpers.js';
import { shapeTransaction, type TransactionSummary } from './_shape.js';

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Amount = z.string().regex(/^\d+(\.\d{1,2})?$/).describe('Positive decimal string, e.g. "125.00".');
const TransactionSort = z.enum(['DATE_DESC', 'DATE_ASC', 'DATE_CREATED_DESC', 'DATE_CREATED_ASC']);
const transactionId = z.string().min(1).describe('Relay `id` from wave_list_transactions.');
/** Integer id from wave_list_accounts or a Relay id. MCP clients often send numbers as strings, so all-digit strings become integers. */
export const AccountRef = z.preprocess(
  (v) => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v),
  z.union([z.number().int().positive(), z.string().min(1)]),
);
const ItemType = z.enum(['DEBIT', 'CREDIT']);
const SplitLine = z.object({
  categoryAccountId: AccountRef.describe('Income, expense or other account for this line: an integer id, or an account `relayId`.'),
  amount: Amount,
  itemType: ItemType.optional().describe("Leave out for the usual side (CREDIT on a deposit, DEBIT on a withdrawal). Give the other side for a line that goes against the flow, e.g. 'POS Fees - Square' as DEBIT on a Square deposit."),
  description: z.string().optional(),
  customerId: z.number().int().positive().optional().describe('Integer `internalId` from wave_list_customers.'),
  tagIds: z.array(z.string()).optional().describe('Tag `id`s from wave_list_tags.'),
  salesTax: z.object({
    accountId: AccountRef.describe('The sales tax liability account (e.g. "Sales Tax"): an account `relayId` from a transaction line, or an integer id.'),
    amount: Amount.describe('Tax collected inside this line; `amount` stays the gross, tax-inclusive figure.'),
  }).optional().describe('Sales tax collected on this line (taxAction COLLECTION), as Wave\'s own split screen records it.'),
  clearTax: z.literal(true).optional().describe('Removes any sales tax already on this line (e.g. a tax wrongly attached to a fee line). Wave keeps a line\'s existing tax on an edit unless told to clear it.'),
});
type SplitLineInput = z.infer<typeof SplitLine>;

const cents = (a: string): number => Math.round(Number(a) * 100);
const fromCents = (c: number): string => (c / 100).toFixed(2);

/** The bank-side total a set of lines nets to, in cents; usual-side lines add, opposite-side lines subtract. */
export function splitNetCents(lines: ReadonlyArray<{ amount: string; itemType: 'DEBIT' | 'CREDIT' }>, usual: 'DEBIT' | 'CREDIT'): number {
  return lines.reduce((sum, l) => sum + (l.itemType === usual ? cents(l.amount) : -cents(l.amount)), 0);
}
const sequence = z.number().int().min(0).optional().describe("The transaction's current `sequence`; read automatically when left out.");

interface Payload {
  didSucceed: boolean;
  inputErrors?: ReadonlyArray<WaveInputError> | null;
  transaction?: unknown;
}

/** Wave's double entry: money into the bank debits it and credits the category; money out does the reverse. */
const ITEM_TYPES = { deposit: { anchor: 'DEBIT', category: 'CREDIT' }, withdrawal: { anchor: 'CREDIT', category: 'DEBIT' } } as const;

export function registerTransactionTools(server: McpServer, client: WaveClient): void {
  /** GraphQL wants Relay account ids; callers pass the integer ids wave_list_accounts gives. */
  const accountRelayIds = async (businessId: string | undefined, refs: Array<number | string>): Promise<Map<number | string, string>> => {
    const ids = refs.filter((r): r is number => typeof r === 'number');
    const byRef = new Map<number | string, string>(refs.filter((r): r is string => typeof r === 'string').map((r) => [r, r]));
    if (ids.length === 0) return byRef;
    const data = await client.gql.execute<{ business: { accounts: { edges: ReadonlyArray<{ node: { id: string; classicId: string | null; name: string } }> } } }>({
      operationName: 'ListAccountIds',
      query: ACCOUNT_IDS_QUERY,
      variables: { businessId: client.businessGlobalId(businessId) },
    });
    const nodes = data.business.accounts.edges.map((e) => e.node);
    for (const node of nodes) if (node.classicId !== null) byRef.set(Number(node.classicId), node.id);
    const missing = ids.filter((id) => !byRef.has(id));
    if (missing.length > 0) {
      // System accounts (exchange gains, payroll and so on) have no classicId; match those by their unique name.
      const rest = await client.rest.get<ReadonlyArray<{ id: number; name: string }>>(`/businesses/${client.businessId(businessId)}/accounts/`, { active_only: false });
      for (const id of missing) {
        const name = rest.find((a) => a.id === id)?.name;
        const same = nodes.filter((n) => n.name === name);
        if (name !== undefined && same.length === 1) byRef.set(id, same[0]!.id);
      }
    }
    for (const id of ids) if (!byRef.has(id)) throw new Error(`No active account with id ${id}; pick one from wave_list_accounts.`);
    return byRef;
  };
  /** The shaped transaction, plus the line `order`s a patch must quote (Wave identifies lines by them). */
  const readTransaction = async (businessId: string | undefined, id: string): Promise<TransactionSummary & { anchorOrder: number | null; lineOrders: Array<number | null> }> => {
    const data = await client.gql.execute<{ business: { transaction: unknown } | null }>({
      operationName: 'GetTransaction',
      query: GET_TRANSACTION_QUERY,
      variables: { businessId: client.businessGlobalId(businessId), transactionId: id },
    });
    const raw = data.business?.transaction as { anchorLineItem?: { order?: number } | null; lineItems?: Array<{ order?: number }> } | undefined;
    if (!raw) throw new Error(`No transaction with id ${id} in this business.`);
    return {
      ...shapeTransaction(raw),
      anchorOrder: raw.anchorLineItem?.order ?? null,
      lineOrders: (raw.lineItems ?? []).map((l) => l.order ?? null),
    };
  };
  const customerRelay = (businessId: string | undefined, customerId: number | undefined): Record<string, string> =>
    customerId === undefined ? {} : { customerId: toCompositeGlobalId(client.businessId(businessId), 'Customer', customerId) };
  /** Turns split-line input into Wave line items (orders from `firstOrder`), checking they net to the bank-side amount. */
  const buildSplitLines = (
    businessId: string | undefined,
    lines: ReadonlyArray<SplitLineInput>,
    usual: 'DEBIT' | 'CREDIT',
    firstOrder: number | null,
    ids: Map<number | string, string>,
  ): { lineItems: Array<Record<string, unknown>>; netCents: number } => {
    if (lines.length === 0) throw new Error('`lines` needs at least one line.');
    const typed = lines.map((l) => ({ ...l, itemType: l.itemType ?? usual }));
    const netCents = splitNetCents(typed, usual);
    if (netCents <= 0) throw new Error('The lines net to zero or less on the usual side; check each line\'s itemType.');
    const lineItems = typed.map((l, i) => {
      const item: Record<string, unknown> = {
        ...(firstOrder === null ? {} : { order: firstOrder + i }),
        category: { type: 'ACCOUNT_ID', accountId: ids.get(l.categoryAccountId) },
        amount: fromCents(cents(l.amount)),
        itemType: l.itemType,
        ...customerRelay(businessId, l.customerId),
      };
      if (l.description) item['description'] = l.description;
      if (l.tagIds !== undefined) item['tagIds'] = l.tagIds;
      if (l.clearTax && l.salesTax !== undefined) throw new Error('Give `salesTax` or `clearTax` on a line, not both.');
      if (l.clearTax) item['taxLiabilities'] = [];
      if (l.salesTax !== undefined) {
        if (cents(l.salesTax.amount) >= cents(l.amount)) throw new Error('A line\'s sales tax must be less than its gross amount.');
        item['taxAction'] = 'COLLECTION';
        item['taxLiabilities'] = [{ accountId: ids.get(l.salesTax.accountId), amount: fromCents(cents(l.salesTax.amount)) }];
      }
      return item;
    });
    return { lineItems, netCents };
  };

  server.registerTool(
    'wave_list_transactions',
    {
      title: 'List Wave transactions',
      description:
        "Lists bookkeeping transactions (bank and cash activity, manual entries, receipts), newest first. Each has its bank or cash `account`, the category `lines` it splits into, tags and a `sequence` the update and delete tools need. Account `id`s are the integers wave_list_accounts uses. Page with `after` set to the previous `pageInfo.endCursor`.",
      inputSchema: {
        businessId: z.uuid().optional(),
        first: z.number().int().min(1).max(100).default(25),
        after: z.string().optional(),
        startDate: IsoDate.optional(),
        endDate: IsoDate.optional(),
        description: z.string().min(1).optional().describe('Match on the description.'),
        tagIds: z.array(z.string()).optional().describe('Tag `id`s from wave_list_tags.'),
        sort: TransactionSort.default('DATE_DESC'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      const filters: Record<string, unknown> = {};
      if (args.startDate !== undefined) filters['startDate'] = args.startDate;
      if (args.endDate !== undefined) filters['endDate'] = args.endDate;
      if (args.description !== undefined) filters['description'] = args.description;
      if (args.tagIds !== undefined) filters['tagIds'] = args.tagIds;
      const data = await client.gql.execute<{ business: { transactions: { pageInfo: unknown; edges: ReadonlyArray<{ node: unknown }> } } }>({
        operationName: 'ListTransactions',
        query: LIST_TRANSACTIONS_QUERY,
        variables: { businessId: client.businessGlobalId(args.businessId), first: args.first, after: args.after ?? null, filters, sort: [args.sort] },
      });
      const conn = data.business.transactions;
      return jsonResult({ transactions: flattenConnection(conn).map(shapeTransaction), pageInfo: conn.pageInfo });
    },
  );

  server.registerTool(
    'wave_get_transaction',
    {
      title: 'Get one Wave transaction',
      description: 'Fetches one transaction with its account, category lines, tags and current `sequence`.',
      inputSchema: { businessId: z.uuid().optional(), transactionId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ businessId, transactionId: id }) => {
      const { anchorOrder: _a, lineOrders: _l, ...transaction } = await readTransaction(businessId, id);
      return jsonResult({ transaction });
    },
  );

  server.registerTool(
    'wave_create_transaction',
    {
      title: 'Record a Wave transaction',
      description:
        "Records money in (deposit) or out (withdrawal) of a bank, cash or credit-card account, categorised to one account (`categoryAccountId`) or split across several (`lines`; give one or the other). Split lines must net to `amount`: e.g. a Square deposit of 95.00 is Sales 100.00 plus 'POS Fees - Square' 5.00 with itemType DEBIT. `accountId` and category ids are integer ids from wave_list_accounts (`is_payment: true` accounts for `accountId`) or account `relayId`s. Sales tax isn't supported here; record taxable sales as invoices.",
      inputSchema: {
        businessId: z.uuid().optional(),
        date: IsoDate,
        description: z.string().min(1),
        amount: Amount,
        direction: z.enum(['deposit', 'withdrawal']),
        accountId: AccountRef.describe('Bank, cash or credit-card account the money moved through: an integer id, or an account `relayId`.'),
        categoryAccountId: AccountRef.optional().describe('Income or expense account to categorise it to: an integer id, or an account `relayId`. Leave out when giving `lines`.'),
        lines: z.array(SplitLine).min(1).optional().describe('Split across several accounts instead of one `categoryAccountId`.'),
        notes: z.string().optional(),
        customerId: z.number().int().positive().optional().describe('Integer `internalId` from wave_list_customers, for income from a customer (single-category only; put it on a line when splitting).'),
        tagIds: z.array(z.string()).optional().describe('Tag `id`s from wave_list_tags (single-category only; put them on a line when splitting).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      if ((args.categoryAccountId === undefined) === (args.lines === undefined)) throw new Error('Give either `categoryAccountId` or `lines`, not both and not neither.');
      const types = ITEM_TYPES[args.direction];
      const ids = await accountRelayIds(args.businessId, [args.accountId, ...(args.lines?.flatMap((l) => [l.categoryAccountId, ...(l.salesTax ? [l.salesTax.accountId] : [])]) ?? [args.categoryAccountId!])]);
      let lineItems: Array<Record<string, unknown>>;
      if (args.lines !== undefined) {
        const split = buildSplitLines(args.businessId, args.lines, types.category, null, ids);
        if (split.netCents !== cents(args.amount)) throw new Error(`The lines net to ${fromCents(split.netCents)}, not the transaction amount ${fromCents(cents(args.amount))}.`);
        lineItems = split.lineItems;
      } else {
        const line: Record<string, unknown> = {
          category: { type: 'ACCOUNT_ID', accountId: ids.get(args.categoryAccountId!) },
          amount: args.amount,
          itemType: types.category,
          ...customerRelay(args.businessId, args.customerId),
        };
        if (args.tagIds !== undefined) line['tagIds'] = args.tagIds;
        lineItems = [line];
      }
      const input: Record<string, unknown> = {
        businessId: client.businessGlobalId(args.businessId),
        date: args.date,
        description: args.description,
        anchorLineItem: { category: { type: 'ACCOUNT_ID', accountId: ids.get(args.accountId) }, amount: args.amount, itemType: types.anchor },
        lineItems,
      };
      if (args.notes !== undefined) input['notes'] = args.notes;
      const data = await client.gql.execute<{ transactionCreate: Payload }>({ operationName: 'CreateTransaction', query: CREATE_TRANSACTION_MUTATION, variables: { input } });
      return jsonResult({ transaction: shapeTransaction(requireDidSucceed('CreateTransaction', data.transactionCreate).transaction) });
    },
  );

  server.registerTool(
    'wave_update_transaction',
    {
      title: 'Update a Wave transaction',
      description:
        "Changes a transaction's date, description or notes, and for a single-category transaction its amount, category, customer or tags. To split it, or to edit an existing split, pass `lines`: the complete new list of category lines (Wave deletes any current line left out). Split lines must net to the transaction amount (or to `amount` when changing it). Sales tax on existing lines is not carried over when `lines` replaces them. Fields left out stay as they are. Changes the verification status only through `verificationStatus`, which is for an explicit user request. The tool reads the current `sequence` itself.",
      inputSchema: {
        businessId: z.uuid().optional(),
        transactionId,
        sequence,
        date: IsoDate.optional(),
        description: z.string().min(1).optional(),
        notes: z.string().optional(),
        amount: Amount.optional(),
        categoryAccountId: AccountRef.optional().describe('Integer id from wave_list_accounts, or an account `relayId`.'),
        customerId: z.number().int().positive().optional(),
        tagIds: z.array(z.string()).optional().describe('Replaces the tags; [] removes them all.'),
        lines: z.array(SplitLine).min(1).optional().describe('Replaces all category lines (split). Not with categoryAccountId, customerId or tagIds. On a journal entry (no bank-side line) give every line an itemType; debits must equal credits.'),
        verificationStatus: z.enum(['VERIFIED', 'NOT_VERIFIED']).optional().describe('Marks the transaction verified or not. Set it only when the user has explicitly asked to verify (or unverify) this transaction.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      if (args.lines !== undefined) {
        if (args.categoryAccountId !== undefined || args.customerId !== undefined || args.tagIds !== undefined) {
          throw new Error('Give `lines` on its own; put the category, customer and tags on each line.');
        }
        const current = await readTransaction(args.businessId, args.transactionId);
        if (!current.account) {
          // Journal entry: no anchor, every line typed, debits equal credits.
          if (args.amount !== undefined) throw new Error('A journal entry has no bank-side amount; change the line amounts instead.');
          if (args.lines.some((l) => l.itemType === undefined)) throw new Error('On a journal entry every line needs an itemType (DEBIT or CREDIT).');
          const debits = args.lines.filter((l) => l.itemType === 'DEBIT').reduce((t, l) => t + cents(l.amount), 0);
          const credits = args.lines.filter((l) => l.itemType === 'CREDIT').reduce((t, l) => t + cents(l.amount), 0);
          if (debits !== credits || debits === 0) throw new Error(`Debits (${fromCents(debits)}) must equal credits (${fromCents(credits)}) and not be zero.`);
          const jids = await accountRelayIds(args.businessId, args.lines.map((l) => l.categoryAccountId));
          const jorders = current.lineOrders.filter((o): o is number => o !== null).sort((a, b) => a - b);
          const lineItems = args.lines.map((l, i) => {
            const item: Record<string, unknown> = {
              ...(i < jorders.length ? { order: jorders[i] } : {}),
              category: { type: 'ACCOUNT_ID', accountId: jids.get(l.categoryAccountId) },
              amount: fromCents(cents(l.amount)),
              itemType: l.itemType,
              ...customerRelay(args.businessId, l.customerId),
            };
            if (l.description) item['description'] = l.description;
            if (l.tagIds !== undefined) item['tagIds'] = l.tagIds;
            return item;
          });
          const jinput: Record<string, unknown> = { id: args.transactionId, sequence: args.sequence ?? current.sequence, lineItems };
          if (args.date !== undefined) jinput['date'] = args.date;
          if (args.description !== undefined) jinput['description'] = args.description;
          if (args.notes !== undefined) jinput['notes'] = args.notes;
          if (args.verificationStatus !== undefined) jinput['verificationStatus'] = args.verificationStatus;
          const jdata = await client.gql.execute<{ transactionPatch: Payload }>({ operationName: 'PatchTransaction', query: PATCH_TRANSACTION_MUTATION, variables: { input: jinput } });
          return jsonResult({ transaction: shapeTransaction(requireDidSucceed('PatchTransaction', jdata.transactionPatch).transaction) });
        }
        const anchorType = current.direction === 'WITHDRAWAL' ? 'CREDIT' : 'DEBIT';
        const usual = anchorType === 'DEBIT' ? 'CREDIT' : 'DEBIT';
        const ids = await accountRelayIds(args.businessId, args.lines.flatMap((l) => [l.categoryAccountId, ...(l.salesTax ? [l.salesTax.accountId] : [])]));
        const split = buildSplitLines(args.businessId, args.lines, usual, null, ids);
        const target = cents(args.amount ?? String(current.amount ?? '0'));
        if (split.netCents !== target) throw new Error(`The lines net to ${fromCents(split.netCents)}, not the transaction amount ${fromCents(target)}.`);
        // Wave identifies existing lines by order (the anchor is 0); reuse the current ones, send extra lines without one.
        const orders = current.lineOrders.filter((o): o is number => o !== null).sort((a, b) => a - b);
        split.lineItems.forEach((item, i) => { if (i < orders.length) item['order'] = orders[i]; });
        const input: Record<string, unknown> = { id: args.transactionId, sequence: args.sequence ?? current.sequence, lineItems: split.lineItems };
        if (args.date !== undefined) input['date'] = args.date;
        if (args.description !== undefined) input['description'] = args.description;
        if (args.notes !== undefined) input['notes'] = args.notes;
        if (args.verificationStatus !== undefined) input['verificationStatus'] = args.verificationStatus;
        if (args.amount !== undefined) {
          input['anchorLineItem'] = { order: current.anchorOrder ?? 0, category: { type: 'ACCOUNT_ID', accountId: current.account.relayId }, amount: fromCents(target), itemType: anchorType };
        }
        const data = await client.gql.execute<{ transactionPatch: Payload }>({ operationName: 'PatchTransaction', query: PATCH_TRANSACTION_MUTATION, variables: { input } });
        return jsonResult({ transaction: shapeTransaction(requireDidSucceed('PatchTransaction', data.transactionPatch).transaction) });
      }
      const lineChange = args.amount !== undefined || args.categoryAccountId !== undefined || args.customerId !== undefined || args.tagIds !== undefined;
      // Line changes rebuild the stored line, so they always need the current transaction.
      const current = lineChange || args.sequence === undefined ? await readTransaction(args.businessId, args.transactionId) : null;
      const input: Record<string, unknown> = { id: args.transactionId, sequence: args.sequence ?? current?.sequence };
      if (args.verificationStatus !== undefined) input['verificationStatus'] = args.verificationStatus;
      if (args.date !== undefined) input['date'] = args.date;
      if (args.description !== undefined) input['description'] = args.description;
      if (args.notes !== undefined) input['notes'] = args.notes;
      if (lineChange && current) {
        const [line, ...rest] = current.lines;
        if (!line || rest.length > 0) throw new Error('Only a transaction with exactly one category line can change its amount, category, customer or tags here.');
        const ids = args.categoryAccountId === undefined ? null : await accountRelayIds(args.businessId, [args.categoryAccountId]);
        const amount = args.amount ?? String(line.amount ?? current.amount ?? '');
        const next: Record<string, unknown> = {
          order: current.lineOrders[0] ?? 0,
          category: { type: 'ACCOUNT_ID', accountId: ids && args.categoryAccountId !== undefined ? ids.get(args.categoryAccountId) : line.account?.relayId },
          amount,
          itemType: line.itemType,
          tagIds: args.tagIds ?? line.tags.map((t) => t.id).filter((id): id is string => id !== null),
          ...(args.customerId !== undefined ? customerRelay(args.businessId, args.customerId) : line.customer?.id ? { customerId: line.customer.id } : {}),
        };
        if (line.description) next['description'] = line.description;
        input['lineItems'] = [next];
        if (args.amount !== undefined && current.account) {
          input['anchorLineItem'] = {
            order: current.anchorOrder ?? 0,
            category: { type: 'ACCOUNT_ID', accountId: current.account.relayId },
            amount,
            itemType: line.itemType === 'CREDIT' ? 'DEBIT' : 'CREDIT',
          };
        }
      }
      const data = await client.gql.execute<{ transactionPatch: Payload }>({ operationName: 'PatchTransaction', query: PATCH_TRANSACTION_MUTATION, variables: { input } });
      return jsonResult({ transaction: shapeTransaction(requireDidSucceed('PatchTransaction', data.transactionPatch).transaction) });
    },
  );

  server.registerTool(
    'wave_create_journal_entry',
    {
      title: 'Record a Wave journal entry',
      description:
        'Records a journal transaction: two or more lines on any accounts, with no bank-side line. Debits must equal credits. Use it for adjustments (e.g. a sales tax adjustment), reclassifications and opening balances. Account ids are integers from wave_list_accounts or account `relayId`s.',
      inputSchema: {
        businessId: z.uuid().optional(),
        date: IsoDate,
        description: z.string().min(1),
        notes: z.string().optional(),
        lines: z.array(z.object({
          accountId: AccountRef.describe('Account for this line: an integer id, or an account `relayId`.'),
          amount: Amount,
          itemType: ItemType,
          description: z.string().optional(),
          customerId: z.number().int().positive().optional().describe('Integer `internalId` from wave_list_customers.'),
        })).min(2),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const debits = args.lines.filter((l) => l.itemType === 'DEBIT').reduce((t, l) => t + cents(l.amount), 0);
      const credits = args.lines.filter((l) => l.itemType === 'CREDIT').reduce((t, l) => t + cents(l.amount), 0);
      if (debits !== credits || debits === 0) throw new Error(`Debits (${fromCents(debits)}) must equal credits (${fromCents(credits)}) and not be zero.`);
      const ids = await accountRelayIds(args.businessId, args.lines.map((l) => l.accountId));
      const lineItems = args.lines.map((l) => {
        const item: Record<string, unknown> = {
          category: { type: 'ACCOUNT_ID', accountId: ids.get(l.accountId) },
          amount: fromCents(cents(l.amount)),
          itemType: l.itemType,
          ...customerRelay(args.businessId, l.customerId),
        };
        if (l.description) item['description'] = l.description;
        return item;
      });
      const input: Record<string, unknown> = { businessId: client.businessGlobalId(args.businessId), date: args.date, description: args.description, lineItems };
      if (args.notes !== undefined) input['notes'] = args.notes;
      const data = await client.gql.execute<{ transactionCreate: Payload }>({ operationName: 'CreateTransaction', query: CREATE_TRANSACTION_MUTATION, variables: { input } });
      return jsonResult({ transaction: shapeTransaction(requireDidSucceed('CreateTransaction', data.transactionCreate).transaction) });
    },
  );

  server.registerTool(
    'wave_delete_transaction',
    {
      title: 'Delete a Wave transaction',
      description: 'Deletes a transaction from the books. This cannot be undone; confirm with the user first. Transactions in a reconciled period should be left alone.',
      inputSchema: { businessId: z.uuid().optional(), transactionId, sequence },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const seq = args.sequence ?? (await readTransaction(args.businessId, args.transactionId)).sequence;
      const data = await client.gql.execute<{ transactionDelete: { didSucceed: boolean; deletedTransactionIds?: string[] | null } }>({
        operationName: 'DeleteTransaction',
        query: DELETE_TRANSACTION_MUTATION,
        variables: { input: { id: args.transactionId, sequence: seq } },
      });
      requireDidSucceed('DeleteTransaction', data.transactionDelete);
      return jsonResult({ ok: true, deletedTransactionIds: data.transactionDelete.deletedTransactionIds ?? [args.transactionId] });
    },
  );
}
