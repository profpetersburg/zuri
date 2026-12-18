// Case decisions with four-eyes approval (back office, CR-2.4).
import { AppError, type Ctx } from '../context.ts';
import { one, tx } from '../db/pool.ts';
import { enqueue } from '../jobs.ts';
import { audit } from '../audit.ts';
import { queueMessage } from '../messages.ts';
import { setting } from './config.ts';
import { transition } from './transitions.ts';
import { requestRefund } from './transfers.ts';

export type Decision = 'release' | 'confirm' | 'dismiss' | 'reject';

export async function decideCase(ctx: Ctx, staff: { id: string; role: string }, caseId: string, decision: Decision, reason: string, ip?: string) {
  if (!reason || reason.trim().length < 5) throw new AppError(400, 'Give a reason for the decision.');
  if (!['compliance', 'mlro'].includes(staff.role) && !(staff.role === 'finance' && decision === 'dismiss')) throw new AppError(403, 'Your role cannot decide cases.');
  if (decision === 'confirm' && staff.role !== 'mlro') throw new AppError(403, 'Only the MLRO can confirm a match.');

  const after = await tx(ctx.db, async (c) => {
    const k = await one(c, 'select * from cases where id=$1 for update', [caseId]);
    if (!k || k.status === 'closed') throw new AppError(404, 'Case not found or already closed.');
    const t = k.transfer_id ? await one(c, 'select * from transfers where id=$1', [k.transfer_id]) : null;

    // Releasing a held transfer above the threshold needs a second, different person (four eyes).
    // The rule applies to the decision that actually frees the money: the last open case on the transfer.
    const threshold = await setting<number>(c, 'four_eyes_threshold_minor');
    const othersOpen = t ? (await one(c, `select count(*)::int n from cases where transfer_id=$1 and id<>$2 and status<>'closed' and severity<>'low'`, [t.id, k.id])).n : 0;
    const needsTwo = decision === 'release' && t && t.status === 'on_hold' && othersOpen === 0 && t.send_minor >= threshold;
    if (needsTwo && k.status === 'open') {
      await c.query(`update cases set status='pending_second_approval', first_decision_by=$2, first_decision=$3 where id=$1`, [k.id, staff.id, decision]);
      await audit(c, `staff:${staff.id}`, 'case.first_approval', `case:${k.id}`, { decision, reason }, ip);
      return { pending: true };
    }
    if (k.status === 'pending_second_approval') {
      if (k.first_decision_by === staff.id) throw new AppError(409, 'A different person must give the second approval.');
      if (k.first_decision !== decision) throw new AppError(409, `The first reviewer chose "${k.first_decision}". Discuss, then decide the same or reopen.`);
    }

    const outcome = decision === 'release' ? 'released' : decision === 'confirm' ? 'confirmed' : decision === 'reject' ? 'resolved' : 'dismissed';
    await c.query(`update cases set status='closed', outcome=$2, decided_by=$3, decision_reason=$4, closed_at=now() where id=$1`, [k.id, outcome, staff.id, reason]);
    await audit(c, `staff:${staff.id}`, `case.${decision}`, `case:${k.id}`, { reason, transfer: k.transfer_id, user: k.user_id }, ip);

    if (t && t.status === 'on_hold') {
      const others = await one(c, `select count(*)::int n from cases where transfer_id=$1 and status<>'closed' and severity <> 'low'`, [t.id]);
      if (decision === 'confirm') {
        await transition(c, t.id, 'frozen', { actor: `staff:${staff.id}`, reason });
        await c.query(`update users set status='frozen', updated_at=now() where id=$1`, [t.user_id]);
      } else if (decision === 'reject') {
        return { refund: t.id };
      } else if (others.n === 0) {
        await transition(c, t.id, 'screening', { actor: `staff:${staff.id}`, reason: 'released after review' });
        await enqueue(c, 'process_transfer', { transferId: t.id, released: true }, { dedupeKey: `process:${t.id}:released:${k.id}` });
      }
    } else if (k.type === 'kyc' && k.user_id) {
      const u = await one(c, 'select * from users where id=$1', [k.user_id]);
      if (decision === 'release' && u.kyc_status === 'on_hold') {
        await c.query(`update users set kyc_status='approved', kyc_tier=greatest(kyc_tier,1), updated_at=now() where id=$1`, [u.id]);
        await queueMessage(c, { userId: u.id, channel: 'email', to: u.email, template: 'kyc_approved' });
      } else if (decision === 'confirm' || decision === 'reject') {
        await c.query(`update users set kyc_status='rejected', status=$2, updated_at=now() where id=$1`, [u.id, decision === 'confirm' ? 'frozen' : u.status]);
        await queueMessage(c, { userId: u.id, channel: 'email', to: u.email, template: 'kyc_rejected' });
      }
    }
    return { closed: true };
  });
  if ('refund' in after && after.refund) {
    await requestRefund(ctx, after.refund, 'Declined after compliance review', `staff:${staff.id}`);
  }
  return after;
}
