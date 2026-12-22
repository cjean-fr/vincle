type Awaitable<T> = T | Promise<T>;

/** One file of the generated site. */
export interface DeployFile {
  /** Path relative to the site root, with forward slashes. */
  path: string;
  /** Absolute path of the generated file, when available. */
  source?: string;
  read(): Promise<Uint8Array>;
}

export interface DeploySite {
  /** Absolute path of the generated site. */
  directory: string;
  files: readonly DeployFile[];
  /** Report the differences and leave the target untouched. */
  dryRun: boolean;
  /** Send every file, unchanged ones included. */
  force: boolean;
  /** Private storage for the deployment record. Omit to send all files without pruning. */
  incrementalState?: IncrementalState;
}

/** Storage for one deployment record, separate from the published site. */
export interface IncrementalState {
  /** Shown in errors. Do not put credentials in this name. */
  name: string;
  /** Return undefined only when this record does not exist. */
  read(): Awaitable<Uint8Array | undefined>;
  /** Replace the entire record atomically. */
  write(content: Uint8Array): Awaitable<void>;
}

export interface DeployReport {
  uploaded: readonly string[];
  removed: readonly string[];
  unchanged: number;
}

/** Where `ssg deploy` publishes the site. */
export interface DeployTarget {
  /** Shown in the summary and in errors, for example `s3://bucket`. */
  name: string;
  deploy(site: DeploySite): Awaitable<DeployReport>;
}

/** Storage that holds the site as plain files; `fileTarget` works out what to send. */
export interface FileStore {
  name: string;
  /** Read a file, if supplied by this store. `fileTarget` does not use it. */
  read?(path: string): Awaitable<Uint8Array | undefined>;
  /** Create or replace files; a visitor must never read a partial one. */
  write(files: readonly DeployFile[]): Awaitable<void>;
  /** Remove files, and the directories this leaves empty. A missing file is not an error. */
  remove(paths: readonly string[]): Awaitable<void>;
  /** Anything stored with the content, such as HTTP headers: a change sends the file again. */
  attributes?(path: string): string;
  /** Reject an unusable configuration before anything is compared or sent. */
  check?(site: DeploySite): Awaitable<void>;
}
