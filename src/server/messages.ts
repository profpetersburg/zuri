// Customer messages (FR-7.3, FR-9). Queued in the `messages` table and sent by a durable job.
import type { Tx } from './db/pool.ts';
import { enqueue } from './jobs.ts';
import { DESTINATIONS, formatMinor, rateToString } from './domain/money.ts';

const SUPPORT = 'support@zuri.example';
const money = (minor: number, ccy: string) => `${formatMinor(minor, ccy)} ${ccy}`;

export function receiptText(t: any, heading: string): string {
  const d = DESTINATIONS[t.country];
  const r = t.recipient;
  return [
    heading, '',
    `Reference: ${t.reference}`,
    `Date: ${new Date(t.created_at).toUTCString()}`,
    `Recipient: ${r.name}, ${r.bank_name}, ${r.account_masked} (${d?.name})`,
    '',
    `You send:           ${money(t.send_minor, t.from_currency)}`,
    `Transfer fee:       ${money(t.fee_minor, t.from_currency)}`,
    `Total paid:         ${money(t.total_minor, t.from_currency)}`,
    `Exchange rate:      1 ${t.from_currency} = ${rateToString(t.rate_e8)} ${t.to_currency}`,
    `Recipient gets:     ${money(t.receive_minor, t.to_currency)}`,
    t.payout_provider_ref ? `Payout reference:   ${t.payout_provider_ref}` : '',
    '',
    'You can cancel for a full refund until we send the money to the recipient.',
    `Problems or complaints: reply to this email or write to ${SUPPORT}. We reply within 15 business days.`,
  ].filter((l) => l !== null).join('\n');
}

type Template = (v: any) => { subject: string; body: string };

export const TEMPLATES: Record<string, Template> = {
  otp: (v) => ({ subject: 'Your Zuri code', body: `Your Zuri code is ${v.code}. It expires in 10 minutes. Zuri will never ask you for this code.` }),
  new_device: (v) => ({ subject: 'New sign-in to Zuri', body: `Someone signed in to your Zuri account from a new device (${v.device}) at ${v.at}. If this wasn't you, sign out all devices from Account settings and contact ${SUPPORT}.` }),
  kyc_approved: () => ({ subject: 'You are verified', body: 'Your identity has been verified. You can now send money with Zuri.' }),
  kyc_retry: () => ({ subject: 'We need you to try again', body: 'We could not verify your identity from what you sent. Please open Zuri and try verification again.' }),
  kyc_rejected: () => ({ subject: 'We could not verify your identity', body: `We are unable to open a Zuri account for you. If you think this is a mistake, contact ${SUPPORT}.` }),
  kyc_review: () => ({ subject: 'Your verification is being reviewed', body: 'Our team is reviewing your verification. We will email you when it is done, usually within one business day.' }),
  payment_received: (v) => ({ subject: `Receipt: payment received (${v.t.reference})`, body: receiptText(v.t, 'We have received your payment and are sending the money.') }),
  delivered: (v) => ({ subject: `Delivered: ${money(v.t.receive_minor, v.t.to_currency)} to ${v.t.recipient.name}`, body: receiptText(v.t, 'Your money has been delivered.') }),
  on_hold: (v) => ({ subject: `Your transfer ${v.t.reference} is being reviewed`, body: 'Your transfer needs a routine check before we can send it. Most checks finish within one business day. We will email you as soon as it moves.' }),
  payout_failed_fix: (v) => ({ subject: `Action needed: ${v.t.reference}`, body: `We could not pay ${v.t.recipient.name}: ${v.reason}. Open Zuri to correct the recipient's details within 7 days, or cancel for a full refund. If you do nothing, we will refund you automatically.` }),
  refunded: (v) => ({ subject: `Refunded: ${v.t.reference}`, body: receiptText(v.t, `We have refunded ${money(v.t.total_minor, v.t.from_currency)} to your original payment method. It can take 5 to 10 days to appear.`) }),
  cancelled: (v) => ({ subject: `Cancelled: ${v.t.reference}`, body: 'Your transfer was cancelled before payment. You have not been charged.' }),
  rate_alert: (v) => ({ subject: `Rate alert: 1 ${v.from} = ${v.rate} ${v.to}`, body: `The rate you asked about has been reached: 1 ${v.from} now buys ${v.rate} ${v.to}. Rates move often; open Zuri to lock it in.` }),
  complaint_ack: (v) => ({ subject: `We received your complaint (${v.ref})`, body: `Thank you for telling us. We will reply by ${v.due}. Your complaint reference is ${v.ref}.` }),
  recipient_delivered: (v) => ({ subject: '', body: `Zuri: ${v.sender} sent you ${money(v.t.receive_minor, v.t.to_currency)}. Ref ${v.t.reference}.` }),
};

export async function queueMessage(c: Tx, m: { userId?: string | null; channel: 'email' | 'sms'; to: string; template: string; vars?: any }) {
  const tpl = TEMPLATES[m.template];
  if (!tpl) throw new Error(`Unknown template ${m.template}`);
  const { subject, body } = tpl(m.vars ?? {});
  const r = await c.query(
    `insert into messages(user_id, channel, recipient, template, subject, body) values ($1,$2,$3,$4,$5,$6) returning id`,
    [m.userId ?? null, m.channel, m.to, m.template, subject || null, body],
  );
  await enqueue(c, 'send_message', { id: r.rows[0].id }, { maxAttempts: 8 });
}
