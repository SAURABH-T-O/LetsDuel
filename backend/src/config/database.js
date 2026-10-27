import dns from 'dns';
import mongoose from 'mongoose';
import { env } from './env.js';

// Resolve SRV records using public DNS to prevent querySrv ETIMEOUT on restricted ISP/router networks
try {
  dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
} catch {
  // Fallback gracefully if setServers is not supported in environment
}

export const connectDatabase = async () => {
  mongoose.set('strictQuery', true);

  const connection = await mongoose.connect(env.mongodb.uri, {
    autoIndex: env.nodeEnv !== 'production',
  });

  return connection;
};

export const disconnectDatabase = async () => {
  await mongoose.disconnect();
};
