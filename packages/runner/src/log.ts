import pc from 'picocolors';

const time = () => pc.dim(new Date().toLocaleTimeString([], { hour12: false }));

export const log = {
  info: (message: string) => console.log(`${time()} ${message}`),
  good: (message: string) => console.log(`${time()} ${pc.green('●')} ${message}`),
  warn: (message: string) => console.warn(`${time()} ${pc.yellow('●')} ${message}`),
  error: (message: string) => console.error(`${time()} ${pc.red('●')} ${message}`),
};
