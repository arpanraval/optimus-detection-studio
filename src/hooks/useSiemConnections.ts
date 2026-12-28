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
    let requests = 0;
    let answered = 0; // the newest request that brought an answer
    const load = async () => {
      const request = ++requests;
      try {
        const all = await integrationService.listIntegrations();
        if (request < answered) return;
        answered = request;
        setLoaded({ userId, connections: all.filter(i => i.user_id === userId) });
      } catch (e) {
        console.warn('[useSiemConnections] could not load connections:', e);
      }
    };
    void load();
    window.addEventListener('focus', load);
    return () => {
      answered = Infinity; // an answer that is still on its way is not wanted any more
      window.removeEventListener('focus', load);
    };
  }, [userId]);

  return loaded && loaded.userId === userId ? loaded.connections : null;
}
