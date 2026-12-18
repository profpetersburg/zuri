-- Launch configuration. Every value here is editable from the back office (versioned).
insert into corridors (country, method)
select c, m from unnest(array['KE','NG','GH','UG','TZ','RW','SN','ET']) c, unnest(array['bank','mobile_money']) m;

-- Fee 0.99 + 0.5%, FX margin 0.5% on every corridor (placeholders until pricing is decided).
insert into pricing (from_currency, country, fee_fixed_minor, fee_bps, margin_bps, created_by, effective_from)
select f, c, 99, 50, 50, 'seed', '2000-01-01'
from unnest(array['GBP','USD','EUR']) f, unnest(array['KE','NG','GH','UG','TZ','RW','SN','ET']) c;

-- Tier 1 = ID + selfie. Tier 2 = enhanced due diligence. Amounts in minor units of the customer's home currency.
insert into limit_tiers (tier, currency, per_transfer, daily, rolling_30d, yearly, created_by, effective_from)
select t, c, p, d, m, y, 'seed', '2000-01-01' from unnest(array['GBP','USD','EUR']) c,
  (values (1, 100000, 200000, 500000, 1500000), (2, 500000, 1000000, 2500000, 7500000)) v(t, p, d, m, y);

insert into settings (key, value) values
  ('terms_version', '"2026-12-01"'),
  ('four_eyes_threshold_minor', '100000'),
  ('support_refund_limit_minor', '50000'),
  ('float_low_balance_minor', '{"KES":50000000,"NGN":500000000,"GHS":2000000,"UGX":5000000000,"TZS":3000000000,"RWF":1500000000,"XOF":700000000,"ETB":15000000}');
