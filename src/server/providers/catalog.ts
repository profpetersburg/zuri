// Payout networks per country. Codes follow Flutterwave's `account_bank` values for mobile money;
// bank lists come from the payout provider's API in live mode.
import type { Bank } from './types.ts';

export const MOBILE_NETWORKS: Record<string, Bank[]> = {
  KE: [{ code: 'MPS', name: 'M-Pesa', method: 'mobile_money' }, { code: 'AIRTEL', name: 'Airtel Money', method: 'mobile_money' }],
  NG: [{ code: '999992', name: 'Opay', method: 'mobile_money' }, { code: '999991', name: 'Palmpay', method: 'mobile_money' }],
  GH: [{ code: 'MTN', name: 'MTN MoMo', method: 'mobile_money' }, { code: 'VODAFONE', name: 'Telecel Cash', method: 'mobile_money' }, { code: 'TIGO', name: 'AirtelTigo Money', method: 'mobile_money' }],
  UG: [{ code: 'MPS', name: 'MTN Mobile Money', method: 'mobile_money' }, { code: 'AIRTEL', name: 'Airtel Money', method: 'mobile_money' }],
  TZ: [{ code: 'MPS', name: 'M-Pesa', method: 'mobile_money' }, { code: 'TIGO', name: 'Tigo Pesa', method: 'mobile_money' }, { code: 'AIRTEL', name: 'Airtel Money', method: 'mobile_money' }],
  RW: [{ code: 'MPS', name: 'MTN MoMo', method: 'mobile_money' }, { code: 'AIRTEL', name: 'Airtel Money', method: 'mobile_money' }],
  SN: [{ code: 'ORANGEMONEY', name: 'Orange Money', method: 'mobile_money' }, { code: 'WAVE', name: 'Wave', method: 'mobile_money' }],
  ET: [{ code: 'TELEBIRR', name: 'Telebirr', method: 'mobile_money' }],
};

export const SANDBOX_BANKS: Record<string, Bank[]> = {
  KE: [{ code: 'KE68', name: 'Equity Bank', method: 'bank' }, { code: 'KE01', name: 'KCB Bank', method: 'bank' }],
  NG: [{ code: '058', name: 'GTBank', method: 'bank' }, { code: '044', name: 'Access Bank', method: 'bank' }, { code: '057', name: 'Zenith Bank', method: 'bank' }],
  GH: [{ code: 'GH040100', name: 'GCB Bank', method: 'bank' }, { code: 'GH130100', name: 'Ecobank Ghana', method: 'bank' }],
  UG: [{ code: 'UG31', name: 'Stanbic Bank Uganda', method: 'bank' }],
  TZ: [{ code: 'TZ03', name: 'CRDB Bank', method: 'bank' }],
  RW: [{ code: 'RW40', name: 'Bank of Kigali', method: 'bank' }],
  SN: [{ code: 'SN010', name: 'CBAO', method: 'bank' }],
  ET: [{ code: 'ET01', name: 'Commercial Bank of Ethiopia', method: 'bank' }],
};

/** Account/phone format per country and method; mobile numbers in international form without '+'. */
export const ACCOUNT_FORMATS: Record<string, { mobile: RegExp; bank: RegExp; mobileHint: string; bankHint: string }> = {
  KE: { mobile: /^2547\d{8}$|^2541\d{8}$/, bank: /^\d{6,16}$/, mobileHint: '2547XXXXXXXX', bankHint: '6 to 16 digits' },
  NG: { mobile: /^\d{10}$/, bank: /^\d{10}$/, mobileHint: '10-digit wallet number', bankHint: '10-digit NUBAN' },
  GH: { mobile: /^233\d{9}$/, bank: /^\d{10,16}$/, mobileHint: '233XXXXXXXXX', bankHint: '10 to 16 digits' },
  UG: { mobile: /^256\d{9}$/, bank: /^\d{9,16}$/, mobileHint: '256XXXXXXXXX', bankHint: '9 to 16 digits' },
  TZ: { mobile: /^255\d{9}$/, bank: /^\d{10,16}$/, mobileHint: '255XXXXXXXXX', bankHint: '10 to 16 digits' },
  RW: { mobile: /^250\d{9}$/, bank: /^\d{10,16}$/, mobileHint: '250XXXXXXXXX', bankHint: '10 to 16 digits' },
  SN: { mobile: /^221\d{9}$/, bank: /^[A-Z0-9]{10,28}$/, mobileHint: '221XXXXXXXXX', bankHint: 'account number or IBAN' },
  ET: { mobile: /^2519\d{8}$/, bank: /^\d{10,16}$/, mobileHint: '2519XXXXXXXX', bankHint: '10 to 16 digits' },
};
