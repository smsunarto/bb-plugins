export const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
export const isMissing = (error: unknown) => errorCode(error) === "ENOENT";
export const isMissingOrNotDir = (error: unknown) => {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
};
export const isSymlinkLoop = (error: unknown) => {
  const code = errorCode(error);
  return code === "ELOOP" || code === "EMLINK";
};
