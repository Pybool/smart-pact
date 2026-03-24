import { createLogger, format, transports } from 'winston';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export function createSmartPactLogger(level: LogLevel = 'info') {
  return createLogger({
    level,
    format: format.combine(
      format.timestamp({ format: 'HH:mm:ss' }),
      format.colorize(),
      format.printf(({ timestamp, level, message }: any) => {
        return `[SmartPact ${timestamp}] ${level}: ${message}`;
      }),
    ),
    transports: [new transports.Console()],
  });
}

export const logger = createSmartPactLogger();
