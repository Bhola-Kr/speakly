import Api from '../api/api';
import { scopedDatabase as database } from './firebase';

export const DEFAULT_MIN_EXPERT_WITHDRAWAL_AMOUNT = 99;

const parseMinimumWithdrawalAmount = (value: unknown) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0
    ? amount
    : DEFAULT_MIN_EXPERT_WITHDRAWAL_AMOUNT;
};

export const getMinimumWithdrawalAmount = async () => {
  try {
    const snapshot = await database()
      .ref('configs/minimumWithdrawalAmount')
      .once('value');
    return parseMinimumWithdrawalAmount(snapshot.val());
  } catch (error) {
    console.warn('Unable to read minimum withdrawal amount:', error);
    return DEFAULT_MIN_EXPERT_WITHDRAWAL_AMOUNT;
  }
};

export const listenMinimumWithdrawalAmount = (
  callback: (amount: number) => void,
) => {
  const ref = database().ref('configs/minimumWithdrawalAmount');
  const listener = ref.on(
    'value',
    snapshot => callback(parseMinimumWithdrawalAmount(snapshot.val())),
    error => {
      console.warn('Unable to load minimum withdrawal amount:', error);
      callback(DEFAULT_MIN_EXPERT_WITHDRAWAL_AMOUNT);
    },
  );
  return () => ref.off('value', listener);
};

export type WithdrawalStatus = 'pending' | 'paid' | 'rejected';

export type WithdrawalRequest = {
  id: string;
  expertUid: string;
  expertName: string;
  phone: string;
  amount: number;
  status: WithdrawalStatus;
  requestedAt: number;
  updatedAt: number;
  processedAt?: number;
  processedBy?: string;
};

export const requestExpertWithdrawal = () =>
  Api.requestVerifiedWithdrawal<WithdrawalRequest>();

export const processWithdrawalRequest = (
  request: WithdrawalRequest,
  decision: 'paid' | 'rejected',
) => Api.processVerifiedWithdrawal(request.id, decision);
