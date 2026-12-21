export { fileTarget } from "./deploy/file-target.js";
export { directory, type DirectoryOptions } from "./deploy/directory.js";
export { netlify, type NetlifyOptions } from "./deploy/netlify.js";
export { s3, type S3Options } from "./deploy/s3.js";
export { sftp, type SftpOptions } from "./deploy/sftp.js";
export type {
  DeployFile,
  DeployReport,
  DeploySite,
  DeployTarget,
  FileStore,
} from "./deploy/types.js";
