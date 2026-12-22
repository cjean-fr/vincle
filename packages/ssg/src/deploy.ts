import { fileState } from "./deploy/local-state.js";
import { s3State } from "./deploy/s3.js";

/** Private storage for the incremental deployment record. */
export const incrementalState = { file: fileState, s3: s3State };

export type { FileStateOptions } from "./deploy/local-state.js";
export { fileTarget } from "./deploy/file-target.js";
export { directory, type DirectoryOptions } from "./deploy/directory.js";
export { s3, type S3Options, type S3StateOptions } from "./deploy/s3.js";
export { sftp, type SftpOptions } from "./deploy/sftp.js";
export type {
  DeployFile,
  DeployReport,
  DeploySite,
  DeployTarget,
  FileStore,
  IncrementalState,
} from "./deploy/types.js";
