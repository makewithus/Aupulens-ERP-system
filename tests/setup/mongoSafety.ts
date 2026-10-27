/**
 * Always-on test guard (loaded for every test file, before the optional disposable-Mongo harness).
 * Database tests may only reach a LOCAL, credential-free, explicitly test-named database. Anything else —
 * a remote/Atlas URI, credentials, an unset MONGODB_URI, or a database without a test name — is refused
 * before any connection is made, so a test that drops or rewrites data can never reach a real database
 * even if production variables are present in the environment.
 */
import mongoose from "mongoose";

const SAFE_TEST_URI = /^mongodb:\/\/(?:localhost|127\.0\.0\.1)(?::\d{2,5})?\/(?:aupulens_test_|aupulens_[a-z]+_test_|ns_migration_)[A-Za-z0-9_-]+(?:\?[^@]*)?$/;

export function assertSafeTestMongoUri(uri: unknown): void {
  // Never echo the URI: it may contain credentials.
  if (typeof uri !== "string" || !SAFE_TEST_URI.test(uri)) {
    throw new Error("Refusing database connection from tests: only local aupulens_test_* / ns_migration_* databases are allowed.");
  }
}

const connect = mongoose.connect.bind(mongoose);
mongoose.connect = ((uri: string, options?: mongoose.ConnectOptions) => {
  assertSafeTestMongoUri(uri);
  return connect(uri, options);
}) as typeof mongoose.connect;

const createConnection = mongoose.createConnection.bind(mongoose);
mongoose.createConnection = ((uri?: string, options?: mongoose.ConnectOptions) => {
  if (uri !== undefined) assertSafeTestMongoUri(uri);
  return createConnection(uri as string, options);
}) as typeof mongoose.createConnection;
