import './globals.css';
import type { Metadata, Viewport } from 'next';
import Link from 'next/link';
import { Inter, JetBrains_Mono } from 'next/font/google';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/components/AuthProvider';
import { AppProvider } from '@/components/AppProvider';
import ResultSheet from '@/components/ResultSheet';
import TabBar from '@/components/TabBar';

const sans = Inter({ subsets: ['latin'], display: 'swap', variable: '--font-sans' });
const mono = JetBrains_Mono({ subsets: ['latin'], display: 'swap', variable: '--font-mono' });

export const metadata: Metadata = { title: 'Football Analyst' };
export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>
        <AuthProvider>
          <AppProvider>
            <header className="topbar" style={{ justifyContent: 'space-between' }}>
              <Link href="/" className="brand" style={{ textDecoration: 'none' }}>Football <b>Analyst</b></Link>
              <Link href="/more" className="btn ghost sm" style={{ minHeight: 34, padding: '0 10px', fontSize: 13 }}>Account</Link>
            </header>
            <div className="wrap">{children}</div>
            <ResultSheet />
            <TabBar />
          </AppProvider>
        </AuthProvider>
      </body>
    </html>
  );
}
