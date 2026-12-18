// Identity verification (FR-2). Status changes only from verified webhooks (re-fetched) or staff.
import { AppError, type Ctx } from '../context.ts';
import { one, tx } from '../db/pool.ts';
import { queueMessage } from '../messages.ts';

export async function startKyc(ctx: Ctx, user: any) {
  if (!user.legal_name || !user.date_of_birth || !user.address) throw new AppError(409, 'Complete your profile first.', 'profile_incomplete');
  if (user.kyc_status === 'rejected') throw new AppError(403, 'We could not verify you. Contact support.', 'kyc_rejected');
  const tier = Math.max(1, user.kyc_tier + (user.kyc_status === 'approved' ? 1 : 0));
  const s = await ctx.providers.kyc.createSession({ kycRef: user.kyc_ref, email: user.email, tier });
  // Opening a session never downgrades an approved customer (FR-2.4).
  if (['not_started', 'retry_required'].includes(user.kyc_status)) {
    await ctx.db.query(`update users set kyc_status='pending', updated_at=now() where id=$1`, [user.id]);
  }
  return s;
}

export async function handleKyc(ctx: Ctx, kycRef: string) {
  const user = await one(ctx.db, 'select * from users where kyc_ref=$1', [kycRef]);
  if (!user) { ctx.log.warn({}, 'KYC event for unknown applicant'); return; }
  const a = await ctx.providers.kyc.getApplicant(kycRef); // SR-3
  if (a.answer === 'pending') return;

  if (a.answer === 'approved') {
    // Screen the customer (sanctions, PEP, adverse media) before they can send (CR-2.3).
    const s = await ctx.providers.screening.screen({ name: user.legal_name, country: user.country, dateOfBirth: user.date_of_birth, kind: 'person' });
    await tx(ctx.db, async (c) => {
      await c.query(`insert into screening_results(user_id, subject, name, country, result, provider_ref, matches) values ($1,'sender',$2,$3,$4,$5,$6)`,
        [user.id, user.legal_name, user.country, s.result, s.reference, JSON.stringify(s.matches)]);
      const newTier = Math.max(user.kyc_tier, a.tier);
      if (s.result === 'clear') {
        await c.query(`update users set kyc_status='approved', kyc_tier=$2, kyc_applicant_id=$3, kyc_document_expires=$4, updated_at=now() where id=$1`,
          [user.id, newTier, a.applicantId, a.documentExpires ?? null]);
        if (user.kyc_status !== 'approved') await queueMessage(c, { userId: user.id, channel: 'email', to: user.email, template: 'kyc_approved' });
      } else {
        await c.query(`update users set kyc_status='on_hold', kyc_tier=$2, kyc_applicant_id=$3, kyc_document_expires=$4, updated_at=now() where id=$1`,
          [user.id, newTier, a.applicantId, a.documentExpires ?? null]);
        await c.query(`insert into cases(type, severity, user_id, subject, summary, details) values ('kyc','high',$1,'sender',$2,$3)`,
          [user.id, `Onboarding screening ${s.result} match`, { matches: s.matches, confirmed: s.result === 'confirmed' }]);
        await queueMessage(c, { userId: user.id, channel: 'email', to: user.email, template: 'kyc_review' });
      }
    });
    return;
  }

  await tx(ctx.db, async (c) => {
    if (user.kyc_status === 'approved' && a.answer !== 'rejected' && a.answer !== 'on_hold') return; // a retry on an upgrade keeps the current tier
    await c.query(`update users set kyc_status=$2, kyc_applicant_id=$3, updated_at=now() where id=$1`, [user.id, a.answer, a.applicantId]);
    if (a.answer === 'on_hold') {
      await c.query(`insert into cases(type, severity, user_id, summary, details) values ('kyc','medium',$1,'KYC provider placed the applicant on hold',$2)`, [user.id, { labels: a.rejectLabels ?? [] }]);
      await queueMessage(c, { userId: user.id, channel: 'email', to: user.email, template: 'kyc_review' });
    } else {
      await queueMessage(c, { userId: user.id, channel: 'email', to: user.email, template: a.answer === 'retry_required' ? 'kyc_retry' : 'kyc_rejected' });
    }
  });
}

/** FR-2.6: ask for re-verification when ID documents expire. */
export async function expirySweep(ctx: Ctx) {
  await ctx.db.query(`update users set kyc_status='retry_required', updated_at=now() where kyc_status='approved' and kyc_document_expires < current_date`);
}
