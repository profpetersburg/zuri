// Recipients (FR-3): server-side, bank/network from the provider list, format checks, name lookup.
import { AppError, type Ctx } from '../context.ts';
import { one, many } from '../db/pool.ts';
import { ACCOUNT_FORMATS } from '../providers/catalog.ts';
import { DESTINATIONS } from './money.ts';
import { namesMatch } from './monitoring.ts';
import { maskAccount } from './transfers.ts';

export const recipientView = (r: any) => ({
  id: r.id, name: r.name, resolvedName: r.resolved_name, nickname: r.nickname, country: r.country, method: r.method,
  bankCode: r.bank_code, bankName: r.bank_name, account: maskAccount(r.account), createdAt: r.created_at,
});

export async function listRecipients(ctx: Ctx, userId: string) {
  return (await many(ctx.db, 'select * from recipients where user_id=$1 and deleted_at is null order by created_at desc', [userId])).map(recipientView);
}

function normaliseAccount(country: string, method: string, account: string) {
  const a = account.replace(/[\s\-()]/g, '').replace(/^\+/, '').toUpperCase();
  const f = ACCOUNT_FORMATS[country]!;
  if (method === 'mobile_money' && !f.mobile.test(a)) throw new AppError(400, `Enter the mobile number as ${f.mobileHint}.`, 'bad_account');
  if (method === 'bank' && !f.bank.test(a)) throw new AppError(400, `Enter the account number (${f.bankHint}).`, 'bad_account');
  return a;
}

/** Step 1: look up the account holder (FR-3.3). */
export async function lookupAccount(ctx: Ctx, b: { country: string; method: string; bankCode: string; account: string }) {
  if (!DESTINATIONS[b.country]) throw new AppError(400, 'Unsupported country.');
  const banks = await ctx.providers.payouts.listBanks(b.country);
  const bank = banks.find((x) => x.code === b.bankCode && x.method === b.method);
  if (!bank) throw new AppError(400, 'Choose a bank or network from the list.', 'bad_bank');
  const account = normaliseAccount(b.country, b.method, b.account);
  const name = await ctx.providers.payouts.resolveAccount(b.country, b.bankCode, account);
  if (name === null) throw new AppError(422, 'We could not find that account. Check the number and the bank or network.', 'account_not_found');
  return { account, bankName: bank.name, holderName: name === 'unsupported' ? null : name };
}

export async function addRecipient(ctx: Ctx, userId: string, b: { name: string; nickname?: string; country: string; method: 'bank' | 'mobile_money'; bankCode: string; account: string; confirmMismatch?: boolean }) {
  const name = b.name.trim().replace(/\s+/g, ' ');
  if (name.length < 3 || !name.includes(' ')) throw new AppError(400, "Enter the recipient's full name (first and last).", 'bad_name');
  const look = await lookupAccount(ctx, b);
  if (look.holderName && !namesMatch(name, look.holderName) && !b.confirmMismatch) {
    throw new AppError(409, `This account belongs to ${look.holderName}. Check the details, or confirm that is who you mean to pay.`, 'name_mismatch');
  }
  const count = await one(ctx.db, 'select count(*)::int n from recipients where user_id=$1 and deleted_at is null', [userId]);
  if (count.n >= 50) throw new AppError(409, 'You have reached the maximum of 50 recipients. Remove one first.');
  const r = await one(
    ctx.db,
    `insert into recipients(user_id, name, resolved_name, nickname, country, method, bank_code, bank_name, account)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
    [userId, name, look.holderName, b.nickname?.trim() || null, b.country, b.method, b.bankCode, look.bankName, look.account],
  );
  return recipientView(r);
}

export async function updateRecipient(ctx: Ctx, userId: string, id: string, b: { nickname?: string | null }) {
  const r = await one(ctx.db, 'update recipients set nickname=$3 where id=$1 and user_id=$2 and deleted_at is null returning *', [id, userId, b.nickname?.trim() || null]);
  if (!r) throw new AppError(404, 'Recipient not found.');
  return recipientView(r);
}

export async function deleteRecipient(ctx: Ctx, userId: string, id: string) {
  const r = await ctx.db.query('update recipients set deleted_at=now() where id=$1 and user_id=$2 and deleted_at is null', [id, userId]);
  if (!r.rowCount) throw new AppError(404, 'Recipient not found.');
}
