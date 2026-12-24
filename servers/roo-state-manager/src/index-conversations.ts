(globalThis as typeof globalThis & { __rsmToolDomain?: 'vibesync' | 'conversations' }).__rsmToolDomain = 'conversations';
await import('./index.js');
export {};
