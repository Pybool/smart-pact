import { SmartPactConfig } from '../types';

let config: Required<SmartPactConfig>;

export function setSmartPactConfig(cfg: Required<SmartPactConfig>) {
  config = cfg;
}

export function getSmartPactConfig(): SmartPactConfig {
  if (!config) {
    throw new Error('SmartPact config has not been initialized.');
  }
  return config;
}
