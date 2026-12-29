(globalThis as typeof globalThis & { __rsmToolDomain?: 'vibesync' | 'conversations' }).__rsmToolDomain = 'vibesync';
await import('./index.js');
export {};
