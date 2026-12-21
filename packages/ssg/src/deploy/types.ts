type Awaitable<T> = T | Promise<T>;

/** One file of the generated site. */
export interface DeployFile {
  /** Path relative to the site root, with forward slashes. */
  path: string;
  /** Absolute path of the generated file; absent for the deployment record. */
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
  /** Contents of a file, or undefined when it does not exist. */
  read(path: string): Awaitable<Uint8Array | undefined>;
  /** Create or replace files; a visitor must never read a partial one. */
  write(files: readonly DeployFile[]): Awaitable<void>;
  /** Remove files, and the directories this leaves empty. A missing file is not an error. */
  remove(paths: readonly string[]): Awaitable<void>;
  /** Anything stored with the content, such as HTTP headers: a change sends the file again. */
  attributes?(path: string): string;
  /** Reject an unusable configuration before anything is compared or sent. */
  check?(site: DeploySite): Awaitable<void>;
}
