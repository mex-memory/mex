/** Compiler fixtures and expected output kept beside the code that tests them. */
export const TEST_DATA_DIRECTORY = "testdata";

const TEST_DATA_PREFIX = `${TEST_DATA_DIRECTORY}/`;
const TEST_DATA_SEGMENT = `/${TEST_DATA_PREFIX}`;

export function isTestDataPath(path: string): boolean {
  return path.startsWith(TEST_DATA_PREFIX) || path.includes(TEST_DATA_SEGMENT);
}
