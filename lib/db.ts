import mongoose from 'mongoose';
import dns from 'dns';
import { installTenantOwnershipGuard } from './db/tenantOwnershipGuard';

// Before any query can run; see the file for why this isn't a mongoose.plugin().
installTenantOwnershipGuard(mongoose);

// Fix for Windows environments where Node c-ares defaults to 127.0.0.1 without a local DNS daemon,
// which causes mongodb+srv:// SRV queries to fail with querySrv ECONNREFUSED in node:internal/dns/promises.
try {
  const servers = dns.getServers();
  if (servers.length === 0 || (servers.length === 1 && servers[0] === '127.0.0.1')) {
    const publicDns = ['8.8.8.8', '1.1.1.1'];
    dns.setServers(publicDns);
    if ((dns as any).promises?.setServers) {
      (dns as any).promises.setServers(publicDns);
    }
  }
} catch {
  // Ignore in environments where setServers is restricted
}

if (!process.env.MONGODB_URI) {
  throw new Error('Please define the MONGODB_URI environment variable inside .env');
}

interface MongooseCache {
  conn: typeof mongoose | null;
  promise: Promise<typeof mongoose> | null;
}

declare global {
  var mongoose: MongooseCache | undefined;
}

const cached: MongooseCache = globalThis.mongoose || { conn: null, promise: null };

if (!globalThis.mongoose) {
  globalThis.mongoose = cached;
}

const connectionOptions = {
  bufferCommands: false,
  // Keep the pool modest for local development and serverless invocations.
  maxPoolSize: 20,
  minPoolSize: 1,
  serverSelectionTimeoutMS: 15_000,
  connectTimeoutMS: 15_000,
  socketTimeoutMS: 45_000,
  heartbeatFrequencyMS: 10_000,
  family: 4,
};

function isTransientConnectionError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  return [
    "MongoNetworkError",
    "MongoNetworkTimeoutError",
    "MongoServerSelectionError",
  ].includes(name);
}

async function connectWithRetry(): Promise<typeof mongoose> {
  // Read now, not at import: the migration dry-run worker switches to its sandbox database after this module loads.
  const uri = process.env.MONGODB_URI!;
  try {
    return await mongoose.connect(uri, connectionOptions);
  } catch (error: any) {
    if (error?.code === "ECONNREFUSED" || error?.syscall === "querySrv") {
      try {
        const publicDns = ["8.8.8.8", "1.1.1.1"];
        dns.setServers(publicDns);
        if ((dns as any).promises?.setServers) {
          (dns as any).promises.setServers(publicDns);
        }
        return await mongoose.connect(uri, connectionOptions);
      } catch {
        // Fall through to standard retry
      }
    }
    if (!isTransientConnectionError(error)) throw error;

    // Atlas connections can occasionally lose a TLS handshake during network
    // changes. Retry one time only; persistent failures still surface quickly.
    await new Promise((resolve) => setTimeout(resolve, 300));
    return mongoose.connect(uri, connectionOptions);
  }
}

async function connectDB() {
  await import("@/lib/dbModels");
  if (cached.conn) {
    return cached.conn;
  }

  if (!cached.promise) {
    cached.promise = connectWithRetry();
  }

  try {
    cached.conn = await cached.promise;
  } catch (e) {
    cached.promise = null;
    throw e;
  }

  return cached.conn;
}

export default connectDB;
