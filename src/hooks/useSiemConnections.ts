// src/hooks/useSiemConnections.ts

import { useEffect, useState } from 'react';
import { integrationService } from '@/lib/integrationService';
import type { Integration } from '@/types/integration';

/** The user's own connections, or null until they are known. Loads again when the window gets focus, because a
 *  connection is often repaired in another tab. */
export function useSiemConnections(userId: string | null): Integration[] | null {
  const [loaded, setLoaded] = useState<{ userId: string; connections: Integration[] } | null>(null);

  useEffect(() => {
    if (!userId) return;
    let latest = 0;
    const load = async () => {
      const request = ++latest;
      try {
        const all = await integrationService.listIntegrations();
        if (request === latest) setLoaded({ userId, connections: all.filter(i => i.user_id === userId) });
      } catch (e) {
        console.warn('[useSiemConnections] could not load connections:', e);
      }
    };
    void load();
    window.addEventListener('focus', load);
    return () => {
      latest++; // an answer that is still on its way is not wanted any more
      window.removeEventListener('focus', load);
    };
  }, [userId]);

  return loaded && loaded.userId === userId ? loaded.connections : null;
}
