// web/src/components/providers.tsx
// Client providers for TanStack Query, Theme, Auth, etc.

'use client';

import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@engenox/design-system/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { ThemeProvider as NextThemesProvider } from 'next-themes';
import * as React from 'react';

interface ProvidersProps {
  children: React.ReactNode;
}

export function Providers({ children }: ProvidersProps) {
  const [queryClient] = React.useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 60 * 1000, // 1 minute
            gcTime: 5 * 60 * 1000, // 5 minutes
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      })
  );

  const ThemeProvider = NextThemesProvider as unknown as React.ComponentType<
    React.PropsWithChildren<{
      attribute?: string;
      defaultTheme?: string;
      enableSystem?: boolean;
    }>
  >;
  const SafeTooltipProvider = TooltipProvider as unknown as React.ComponentType<React.PropsWithChildren>;

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
        <SafeTooltipProvider>
          {children}
          <Toaster />
          <ReactQueryDevtools initialIsOpen={false} />
        </SafeTooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}