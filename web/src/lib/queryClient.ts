import { QueryClient } from '@tanstack/react-query';

export const hubQueryKeys = {
  groups: ['hub', 'groups'] as const,
  group: (groupId: string) => ['hub', 'group', groupId] as const,
  invites: (groupId: string) => ['hub', 'invites', groupId] as const,
};

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      gcTime: 15 * 60_000,
      retry: 1,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
});
