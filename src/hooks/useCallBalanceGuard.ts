import { useCallback } from 'react';
import { Alert } from 'react-native';

import { MIN_CALL_BALANCE } from '../constants/constants';
import { useUser } from './UserContext';
import { useActiveCall } from './ActiveCallContext';
import { copy } from '../constants/strings';

/**
 * Prevents callers from starting a paid call when their coin balance is low.
 */
export const useCallBalanceGuard = (navigation: any) => {
  const { user } = useUser();
  const { activeCall, showCall } = useActiveCall();

  return useCallback(() => {
    if (activeCall) {
      showCall();
      return false;
    }
    const isRegularUser = user?.isExpert !== true;
    const balance = Number(user?.wallet?.balance || 0);
    if (!isRegularUser || balance >= MIN_CALL_BALANCE) {
      return true;
    }

    Alert.alert(
      copy.wallet.lowBalanceTitle,
      'Add coins to your wallet to start a call.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: copy.wallet.addCoins,
          onPress: () => navigation.navigate('Wallet'),
        },
      ],
    );

    return false;
  }, [activeCall, showCall, navigation, user?.isExpert, user?.wallet?.balance]);
};
