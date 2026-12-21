import { describe, expect, it } from 'vitest';
import { registerTransactionTools } from './transactions.js';
import { registerTagTools } from './tags.js';
import { ACCOUNT_IDS_QUERY, GET_TRANSACTION_QUERY, LIST_TAGS_QUERY, LIST_TRANSACTIONS_QUERY } from './_queries.js';
import { CREATE_TAG_MUTATION, CREATE_TRANSACTION_MUTATION, DELETE_TAGS_MUTATION, DELETE_TRANSACTION_MUTATION, PATCH_TRANSACTION_MUTATION } from './_mutations.js';
import { BUSINESS_GLOBAL_ID, BUSINESS_UUID, createMockClient, createStubServer } from './_test_utils.js';

const CASH = 'ACCT_CASH_RELAY';
const SALES = 'ACCT_SALES_RELAY';
const OFFICE = 'ACCT_OFFICE_RELAY';
const ACCOUNTS = {
  business: { id: BUSINESS_GLOBAL_ID, accounts: { edges: [
    { node: { id: CASH, classicId: '101', name: 'Cash on Hand' } },
    { node: { id: SALES, classicId: '401', name: 'Sales' } },
    { node: { id: OFFICE, classicId: '501', name: 'Office Supplies' } },
    { node: { id: 'ACCT_NO_CLASSIC', classicId: null, name: 'Payable' } },
  ] } },
};
const RAW_TX = {
  id: 'TX1', date: '2026-11-01', description: 'Deposit', notes: '', amount: '25', direction: 'DEPOSIT', sequence: 3,
  verificationStatus: 'NOT_VERIFIED', missingFields: [], currency: { code: 'CAD' }, origin: { type: 'MANUAL' },
  anchorLineItem: { order: 0, account: { id: CASH, classicId: '101', name: 'Cash on Hand' }, amount: '25', itemType: 'DEBIT' },
  lineItems: [{ order: 1, account: { id: SALES, classicId: '401', name: 'Sales' }, amount: '25', itemType: 'CREDIT', description: '', customer: null, tags: [{ id: 'TAG1', name: 'Q4' }] }],
};

function setup() {
  const stub = createStubServer();
  const mock = createMockClient();
  registerTransactionTools(stub.server as never, mock.client);
  registerTagTools(stub.server as never, mock.client);
  return { stub, mock };
}

describe('transaction tools', () => {
  it('lists transactions with filters and shapes accounts to wave_list_accounts ids', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transactions: { pageInfo: { hasNextPage: false, endCursor: 'c1' }, edges: [{ node: RAW_TX }] } } });
    const out = (await stub.parsed('wave_list_transactions', { startDate: '2026-10-01', description: 'Deposit', after: 'c0' })) as { transactions: unknown[]; pageInfo: unknown };
    const call = mock.gql.execute.mock.calls[0]![0];
    expect(call.query).toBe(LIST_TRANSACTIONS_QUERY);
    expect(call.variables).toEqual({ businessId: BUSINESS_GLOBAL_ID, first: 25, after: 'c0', filters: { startDate: '2026-10-01', description: 'Deposit' }, sort: ['DATE_DESC'] });
    expect(out.pageInfo).toEqual({ hasNextPage: false, endCursor: 'c1' });
    expect(out.transactions[0]).toEqual({
      id: 'TX1', date: '2026-11-01', description: 'Deposit', notes: '', amount: '25', currency: 'CAD', direction: 'DEPOSIT', sequence: 3,
      verificationStatus: 'NOT_VERIFIED', origin: 'MANUAL', missingFields: [],
      account: { id: 101, relayId: CASH, name: 'Cash on Hand' },
      lines: [{ account: { id: 401, relayId: SALES, name: 'Sales' }, amount: '25', itemType: 'CREDIT', description: '', customer: null, tags: [{ id: 'TAG1', name: 'Q4' }] }],
    });
  });

  it('creates a deposit by debiting the bank account and crediting the category', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    mock.gql.execute.mockResolvedValueOnce({ transactionCreate: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_create_transaction', { date: '2026-11-01', description: 'Deposit', amount: '25.00', direction: 'deposit', accountId: 101, categoryAccountId: 401, customerId: 7, tagIds: ['TAG1'] });
    expect(mock.gql.execute.mock.calls[0]![0].query).toBe(ACCOUNT_IDS_QUERY);
    const call = mock.gql.execute.mock.calls[1]![0];
    expect(call.query).toBe(CREATE_TRANSACTION_MUTATION);
    expect(call.variables.input).toEqual({
      businessId: BUSINESS_GLOBAL_ID, date: '2026-11-01', description: 'Deposit',
      anchorLineItem: { category: { type: 'ACCOUNT_ID', accountId: CASH }, amount: '25.00', itemType: 'DEBIT' },
      lineItems: [{
        category: { type: 'ACCOUNT_ID', accountId: SALES }, amount: '25.00', itemType: 'CREDIT', tagIds: ['TAG1'],
        customerId: Buffer.from(`Business:${BUSINESS_UUID};Customer:7`, 'utf8').toString('base64'),
      }],
    });
  });

  it('creates a withdrawal the other way round, and skips the account lookup for relay ids', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ transactionCreate: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_create_transaction', { date: '2026-11-01', description: 'Paper', amount: '5', direction: 'withdrawal', accountId: CASH, categoryAccountId: OFFICE });
    expect(mock.gql.execute).toHaveBeenCalledTimes(1);
    const input = mock.gql.execute.mock.calls[0]![0].variables.input;
    expect(input.anchorLineItem.itemType).toBe('CREDIT');
    expect(input.lineItems[0]).toMatchObject({ category: { accountId: OFFICE }, itemType: 'DEBIT' });
  });

  it('matches a system account without a classicId by its unique name', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, accounts: { edges: [...ACCOUNTS.business.accounts.edges, { node: { id: 'ACCT_FX', classicId: null, name: 'Gain on Foreign Exchange' } }] } } });
    mock.rest.get.mockResolvedValueOnce([{ id: 301, name: 'Gain on Foreign Exchange' }]);
    mock.gql.execute.mockResolvedValueOnce({ transactionCreate: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_create_transaction', { date: '2026-11-01', description: 'FX', amount: '1', direction: 'deposit', accountId: 101, categoryAccountId: 301 });
    expect(mock.gql.execute.mock.calls[1]![0].variables.input.lineItems[0].category.accountId).toBe('ACCT_FX');
  });

  it('rejects an account id wave_list_accounts would not give', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    mock.rest.get.mockResolvedValueOnce([]);
    await expect(stub.invoke('wave_create_transaction', { date: '2026-11-01', description: 'x', amount: '1', direction: 'deposit', accountId: 999, categoryAccountId: 401 })).rejects.toThrow(/No active account with id 999/);
  });

  it('accepts integer account ids sent as strings, as MCP clients often do', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    mock.gql.execute.mockResolvedValueOnce({ transactionCreate: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_create_transaction', { date: '2026-11-01', description: 'x', amount: '1', direction: 'deposit', accountId: '101', categoryAccountId: '401' });
    const input = mock.gql.execute.mock.calls[1]![0].variables.input;
    expect(input.anchorLineItem.category.accountId).toBe(CASH);
    expect(input.lineItems[0].category.accountId).toBe(SALES);
  });

  it('creates a split deposit: gross sales credit plus a fee line debited against the flow', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    mock.gql.execute.mockResolvedValueOnce({ transactionCreate: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_create_transaction', {
      date: '2026-11-01', description: 'Square', amount: '95', direction: 'deposit', accountId: 101,
      lines: [
        { categoryAccountId: 401, amount: '100', customerId: 7 },
        { categoryAccountId: 501, amount: '5', itemType: 'DEBIT', description: 'fee' },
      ],
    });
    expect(mock.gql.execute.mock.calls[0]![0].query).toBe(ACCOUNT_IDS_QUERY);
    const input = mock.gql.execute.mock.calls[1]![0].variables.input;
    expect(input.anchorLineItem).toEqual({ category: { type: 'ACCOUNT_ID', accountId: CASH }, amount: '95', itemType: 'DEBIT' });
    expect(input.lineItems).toEqual([
      { category: { type: 'ACCOUNT_ID', accountId: SALES }, amount: '100.00', itemType: 'CREDIT', customerId: Buffer.from(`Business:${BUSINESS_UUID};Customer:7`, 'utf8').toString('base64') },
      { category: { type: 'ACCOUNT_ID', accountId: OFFICE }, amount: '5.00', itemType: 'DEBIT', description: 'fee' },
    ]);
  });

  it('records sales tax inside a split line the way the Wave UI does', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ transactionCreate: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_create_transaction', {
      date: '2026-11-03', description: 'Alarm', amount: '208.84', direction: 'deposit', accountId: CASH,
      lines: [
        { categoryAccountId: SALES, amount: '218.17', salesTax: { accountId: 'ACCT_TAX_RELAY', amount: '16.63' } },
        { categoryAccountId: OFFICE, amount: '9.33', itemType: 'DEBIT' },
      ],
    });
    const input = mock.gql.execute.mock.calls[0]![0].variables.input;
    expect(input.lineItems[0]).toEqual({ category: { type: 'ACCOUNT_ID', accountId: SALES }, amount: '218.17', itemType: 'CREDIT', taxAction: 'COLLECTION', taxLiabilities: [{ accountId: 'ACCT_TAX_RELAY', amount: '16.63' }] });
    expect(input.lineItems[1]).toEqual({ category: { type: 'ACCOUNT_ID', accountId: OFFICE }, amount: '9.33', itemType: 'DEBIT' });
  });

  it('refuses split lines that do not net to the amount, before writing anything', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    await expect(stub.invoke('wave_create_transaction', {
      date: '2026-11-01', description: 'x', amount: '96', direction: 'deposit', accountId: 101,
      lines: [{ categoryAccountId: 401, amount: '100' }, { categoryAccountId: 501, amount: '5', itemType: 'DEBIT' }],
    })).rejects.toThrow(/net to 95.00, not the transaction amount 96.00/);
    expect(mock.gql.execute).toHaveBeenCalledTimes(1);
  });

  it('wants exactly one of categoryAccountId and lines', async () => {
    const { stub } = setup();
    await expect(stub.invoke('wave_create_transaction', { date: '2026-11-01', description: 'x', amount: '1', direction: 'deposit', accountId: 101 })).rejects.toThrow(/either `categoryAccountId` or `lines`/);
    await expect(stub.invoke('wave_create_transaction', { date: '2026-11-01', description: 'x', amount: '1', direction: 'deposit', accountId: 101, categoryAccountId: 401, lines: [{ categoryAccountId: 401, amount: '1' }] })).rejects.toThrow(/either `categoryAccountId` or `lines`/);
  });

  it('updates the description with the current sequence and leaves the lines alone', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transaction: RAW_TX } });
    mock.gql.execute.mockResolvedValueOnce({ transactionPatch: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_update_transaction', { transactionId: 'TX1', description: 'Renamed' });
    expect(mock.gql.execute.mock.calls[0]![0].query).toBe(GET_TRANSACTION_QUERY);
    const call = mock.gql.execute.mock.calls[1]![0];
    expect(call.query).toBe(PATCH_TRANSACTION_MUTATION);
    expect(call.variables.input).toEqual({ id: 'TX1', sequence: 3, description: 'Renamed' });
  });

  it('rebuilds the single line, keeping its tags, when the amount changes', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transaction: RAW_TX } });
    mock.gql.execute.mockResolvedValueOnce({ transactionPatch: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_update_transaction', { transactionId: 'TX1', amount: '30.00' });
    expect(mock.gql.execute.mock.calls[1]![0].variables.input).toEqual({
      id: 'TX1', sequence: 3,
      lineItems: [{ order: 1, category: { type: 'ACCOUNT_ID', accountId: SALES }, amount: '30.00', itemType: 'CREDIT', tagIds: ['TAG1'] }],
      anchorLineItem: { order: 0, category: { type: 'ACCOUNT_ID', accountId: CASH }, amount: '30.00', itemType: 'DEBIT' },
    });
  });

  it('refuses line changes on a split transaction', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transaction: { ...RAW_TX, lineItems: [RAW_TX.lineItems[0], RAW_TX.lineItems[0]] } } });
    await expect(stub.invoke('wave_update_transaction', { transactionId: 'TX1', tagIds: [] })).rejects.toThrow(/exactly one category line/);
  });

  it('edits a split: reuses current line orders, sends extra lines without one, leaves the anchor alone', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transaction: RAW_TX } });
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    mock.gql.execute.mockResolvedValueOnce({ transactionPatch: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_update_transaction', {
      transactionId: 'TX1',
      lines: [{ categoryAccountId: 401, amount: '27' }, { categoryAccountId: '501', amount: '2', itemType: 'DEBIT' }],
    });
    const call = mock.gql.execute.mock.calls[2]![0];
    expect(call.query).toBe(PATCH_TRANSACTION_MUTATION);
    expect(call.variables.input).toEqual({
      id: 'TX1', sequence: 3,
      lineItems: [
        { order: 1, category: { type: 'ACCOUNT_ID', accountId: SALES }, amount: '27.00', itemType: 'CREDIT' },
        { category: { type: 'ACCOUNT_ID', accountId: OFFICE }, amount: '2.00', itemType: 'DEBIT' },
      ],
    });
  });

  it('clears the tax on a line when asked', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transaction: RAW_TX } });
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    mock.gql.execute.mockResolvedValueOnce({ transactionPatch: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_update_transaction', { transactionId: 'TX1', lines: [{ categoryAccountId: 401, amount: '27' }, { categoryAccountId: 501, amount: '2', itemType: 'DEBIT', clearTax: true }] });
    expect(mock.gql.execute.mock.calls[2]![0].variables.input.lineItems[1]).toEqual({ category: { type: 'ACCOUNT_ID', accountId: OFFICE }, amount: '2.00', itemType: 'DEBIT', taxLiabilities: [] });
  });

  it('refuses a split edit that does not net to the transaction amount, before writing', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transaction: RAW_TX } });
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    await expect(stub.invoke('wave_update_transaction', { transactionId: 'TX1', lines: [{ categoryAccountId: 401, amount: '20' }] })).rejects.toThrow(/net to 20.00, not the transaction amount 25.00/);
    expect(mock.gql.execute).toHaveBeenCalledTimes(2);
  });

  it('sends the anchor with the new total when a split edit changes the amount', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transaction: RAW_TX } });
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    mock.gql.execute.mockResolvedValueOnce({ transactionPatch: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_update_transaction', { transactionId: 'TX1', amount: '30', lines: [{ categoryAccountId: 401, amount: '30' }] });
    expect(mock.gql.execute.mock.calls[2]![0].variables.input.anchorLineItem).toEqual({ order: 0, category: { type: 'ACCOUNT_ID', accountId: CASH }, amount: '30.00', itemType: 'DEBIT' });
  });

  it('will not mix lines with single-line fields', async () => {
    const { stub } = setup();
    await expect(stub.invoke('wave_update_transaction', { transactionId: 'TX1', tagIds: [], lines: [{ categoryAccountId: 401, amount: '25' }] })).rejects.toThrow(/Give `lines` on its own/);
  });

  it('creates a balanced journal entry with no bank-side line', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    mock.gql.execute.mockResolvedValueOnce({ transactionCreate: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_create_journal_entry', {
      date: '2026-11-30', description: 'Adjust', notes: 'n',
      lines: [{ accountId: 501, amount: '0.12', itemType: 'DEBIT', description: 'd' }, { accountId: 401, amount: '0.12', itemType: 'CREDIT' }],
    });
    const call = mock.gql.execute.mock.calls[1]![0];
    expect(call.query).toBe(CREATE_TRANSACTION_MUTATION);
    expect(call.variables.input).toEqual({
      businessId: BUSINESS_GLOBAL_ID, date: '2026-11-30', description: 'Adjust', notes: 'n',
      lineItems: [
        { category: { type: 'ACCOUNT_ID', accountId: OFFICE }, amount: '0.12', itemType: 'DEBIT', description: 'd' },
        { category: { type: 'ACCOUNT_ID', accountId: SALES }, amount: '0.12', itemType: 'CREDIT' },
      ],
    });
  });

  it('refuses an unbalanced journal entry without calling Wave', async () => {
    const { stub, mock } = setup();
    await expect(stub.invoke('wave_create_journal_entry', {
      date: '2026-11-30', description: 'x',
      lines: [{ accountId: 501, amount: '1', itemType: 'DEBIT' }, { accountId: 401, amount: '0.99', itemType: 'CREDIT' }],
    })).rejects.toThrow(/Debits \(1.00\) must equal credits \(0.99\)/);
    expect(mock.gql.execute).not.toHaveBeenCalled();
  });

  it('edits a journal entry: typed, balanced lines reuse the current orders', async () => {
    const { stub, mock } = setup();
    const JOURNAL = { ...RAW_TX, anchorLineItem: null, direction: null, lineItems: [{ ...RAW_TX.lineItems[0], order: 0, itemType: 'DEBIT' }, { ...RAW_TX.lineItems[0], order: 1 }] };
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transaction: JOURNAL } });
    mock.gql.execute.mockResolvedValueOnce(ACCOUNTS);
    mock.gql.execute.mockResolvedValueOnce({ transactionPatch: { didSucceed: true, transaction: JOURNAL } });
    await stub.invoke('wave_update_transaction', { transactionId: 'TX1', lines: [{ categoryAccountId: 501, amount: '12.92', itemType: 'DEBIT' }, { categoryAccountId: 401, amount: '12.92', itemType: 'CREDIT' }] });
    expect(mock.gql.execute.mock.calls[2]![0].variables.input).toEqual({
      id: 'TX1', sequence: 3,
      lineItems: [
        { order: 0, category: { type: 'ACCOUNT_ID', accountId: OFFICE }, amount: '12.92', itemType: 'DEBIT' },
        { order: 1, category: { type: 'ACCOUNT_ID', accountId: SALES }, amount: '12.92', itemType: 'CREDIT' },
      ],
    });
  });

  it('refuses an unbalanced journal edit before writing', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ business: { id: BUSINESS_GLOBAL_ID, transaction: { ...RAW_TX, anchorLineItem: null } } });
    await expect(stub.invoke('wave_update_transaction', { transactionId: 'TX1', lines: [{ categoryAccountId: 501, amount: '1', itemType: 'DEBIT' }, { categoryAccountId: 401, amount: '2', itemType: 'CREDIT' }] })).rejects.toThrow(/Debits \(1.00\) must equal credits \(2.00\)/);
    expect(mock.gql.execute).toHaveBeenCalledTimes(1);
  });

  it('sets the verification status only when asked', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ transactionPatch: { didSucceed: true, transaction: RAW_TX } });
    await stub.invoke('wave_update_transaction', { transactionId: 'TX1', sequence: 3, verificationStatus: 'VERIFIED' });
    expect(mock.gql.execute.mock.calls[0]![0].variables.input).toEqual({ id: 'TX1', sequence: 3, verificationStatus: 'VERIFIED' });
  });

  it('deletes with the given sequence without reading first', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ transactionDelete: { didSucceed: true, deletedTransactionIds: ['TX1'] } });
    const out = await stub.parsed('wave_delete_transaction', { transactionId: 'TX1', sequence: 4 });
    expect(mock.gql.execute.mock.calls[0]![0].query).toBe(DELETE_TRANSACTION_MUTATION);
    expect(mock.gql.execute.mock.calls[0]![0].variables.input).toEqual({ id: 'TX1', sequence: 4 });
    expect(out).toEqual({ ok: true, deletedTransactionIds: ['TX1'] });
  });
});

describe('tag tools', () => {
  it('lists tags with the page-number pagination Wave wants', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ accountingTags: { edges: [{ node: { id: 'TAG1', name: 'Q4', description: '', archived: false, group: { id: 'G', name: 'Quarters' } } }], pageInfo: { currentPage: 1, totalPages: 1 } } });
    const out = await stub.parsed('wave_list_tags', {});
    const call = mock.gql.execute.mock.calls[0]![0];
    expect(call.query).toBe(LIST_TAGS_QUERY);
    expect(call.variables).toEqual({ businessId: BUSINESS_GLOBAL_ID, pagination: { pageNumber: 1, resultsPerPage: 100 } });
    expect(out).toEqual({ tags: [{ id: 'TAG1', name: 'Q4', description: '', archived: false, group: 'Quarters' }], pageInfo: { currentPage: 1, totalPages: 1 } });
  });

  it('creates and deletes a tag', async () => {
    const { stub, mock } = setup();
    mock.gql.execute.mockResolvedValueOnce({ createAccountingTag: { didSucceed: true, tag: { id: 'TAG2', name: 'Trip', description: null, archived: false } } });
    mock.gql.execute.mockResolvedValueOnce({ deleteAccountingTags: { didSucceed: true } });
    expect(await stub.parsed('wave_create_tag', { name: 'Trip' })).toEqual({ tag: { id: 'TAG2', name: 'Trip', description: null, archived: false, group: null } });
    expect(mock.gql.execute.mock.calls[0]![0].query).toBe(CREATE_TAG_MUTATION);
    await stub.invoke('wave_delete_tag', { tagId: 'TAG2' });
    expect(mock.gql.execute.mock.calls[1]![0].query).toBe(DELETE_TAGS_MUTATION);
    expect(mock.gql.execute.mock.calls[1]![0].variables.input).toEqual({ businessId: BUSINESS_GLOBAL_ID, tagIds: ['TAG2'] });
  });
});
