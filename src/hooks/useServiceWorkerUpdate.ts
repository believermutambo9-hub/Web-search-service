import { useEffect, useState } from 'react';
import {
  applySwUpdate,
  dismissSwUpdate,
  getSwUpdateState,
  subscribeSwUpdateState,
  type SwUpdateState,
} from '../utils/swManager';

export function useServiceWorkerUpdate() {
  const [swState, setSwState] = useState<SwUpdateState>(getSwUpdateState);

  useEffect(() => {
    return subscribeSwUpdateState(setSwState);
  }, []);

  return {
    updateAvailable: swState.updateAvailable && !swState.dismissed,
    isUpdating: swState.isUpdating,
    applyUpdate: applySwUpdate,
    dismissUpdate: dismissSwUpdate,
  };
}
