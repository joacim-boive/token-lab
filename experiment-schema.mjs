import {
  VALID_AGENTS,
  VALID_EFFORT,
  VALID_GRAPHIFY,
  VALID_INSTRUCTIONS,
  VALID_MCP,
  VALID_PR_TESTS,
  VALID_RTK,
  VALID_SKILLS_MODE
} from './runner.mjs';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const strings = { type: 'array', items: string };
const choice = (options) => ({ type: 'string', enum: [...options] });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const object = (properties) => ({ type: 'object', additionalProperties: false, properties });
const agent = { agent: choice(VALID_AGENTS), model: { ...string, maxLength: 120 } };
const variant = object({
  ...agent,
  id: string,
  label: { ...string, maxLength: 120 },
  isBaseline: boolean,
  baseRef: { ...string, maxLength: 200 },
  effort: choice(VALID_EFFORT),
  rtk: choice(VALID_RTK),
  graphify: choice(VALID_GRAPHIFY),
  instructions: choice(VALID_INSTRUCTIONS),
  customInstructions: { ...string, maxLength: 16000 },
  includePersonalInstructions: boolean,
  skills: object({
    mode: choice(VALID_SKILLS_MODE),
    enable: strings,
    disable: strings,
    useWorkingTree: boolean
  }),
  mcp: choice(VALID_MCP),
  mcpServers: strings
});

export const experimentSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'Token Lab experiment',
  required: ['name', 'repo', 'prompt', 'variants'],
  ...object({
    name: { ...string, maxLength: 160 },
    repo: string,
    baseRef: string,
    prompt: string,
    mode: choice(['ab', 'replay']),
    setupCmd: { ...string, maxLength: 2000 },
    verifyCmd: { ...string, maxLength: 2000 },
    repeats: integer(1, 10),
    concurrency: integer(1, 8),
    verifyRetries: { ...integer(0, 10), default: 3 },
    timeoutSec: integer(15, 3600),
    idleTimeoutSec: integer(0, 3600),
    keepWorktrees: { ...boolean, default: true },
    variants: { type: 'array', minItems: 1, maxItems: 16, items: variant },
    judge: object({ enabled: boolean, ...agent }),
    arena: object({
      enabled: boolean,
      mode: choice(['quick', 'battle']),
      runOnPartialPass: boolean,
      reviewer1: object(agent),
      reviewer2: object(agent),
      judge: object(agent)
    }),
    source: object({
      kind: choice(['pr', 'branch']),
      provider: string,
      prId: string,
      prUrl: string,
      prTitle: string,
      sourceBranch: string,
      targetBranch: string,
      targetSha: string,
      changedFiles: strings,
      testFiles: strings,
      deletedTestFiles: strings,
      diffFiles: { type: 'number' },
      diffAdded: { type: 'number' },
      diffDeleted: { type: 'number' },
      diffPatch: string,
      prTests: choice(VALID_PR_TESTS),
      includeOriginal: boolean,
      verifyOriginal: boolean
    })
  }),
  examples: [
    {
      name: 'Instructions: HEAD vs local edits',
      repo: '.',
      prompt: 'Fix the failing unit test without modifying tests.',
      verifyCmd: 'node --test',
      verifyRetries: 3,
      variants: [
        { label: 'HEAD', instructions: 'project', isBaseline: true },
        { label: 'Local', instructions: 'working-tree' }
      ]
    },
    {
      name: 'Reasoning effort',
      repo: '.',
      prompt: 'Fix the failing unit test without modifying tests.',
      verifyCmd: 'node --test',
      verifyRetries: 3,
      variants: [
        { label: 'Low', effort: 'low' },
        { label: 'High', effort: 'high' }
      ]
    }
  ]
};

// Check CLI input before the UI-oriented normalizer can silently clamp or default it.
export function checkSpec(value, schema = experimentSchema, key = 'spec') {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${key} must be an object`);
    }
    for (const name of schema.required || []) {
      if (!Object.hasOwn(value, name)) throw new Error(`${key}.${name} is required`);
    }
    for (const [name, child] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, name)) throw new Error(`Unknown field: ${key}.${name}`);
      checkSpec(child, schema.properties[name], `${key}.${name}`);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
    if (value.length < schema.minItems || value.length > schema.maxItems) {
      throw new Error(`${key} must contain ${schema.minItems}-${schema.maxItems} items`);
    }
    value.forEach((item, i) => checkSpec(item, schema.items, `${key}[${i}]`));
  } else if (schema.type === 'integer') {
    if (!Number.isInteger(value) || value < schema.minimum || value > schema.maximum) {
      throw new Error(`${key} must be an integer from ${schema.minimum} to ${schema.maximum}`);
    }
  } else if (typeof value !== schema.type) {
    throw new Error(`${key} must be a ${schema.type}`);
  } else if (schema.enum && !schema.enum.includes(value)) {
    throw new Error(`${key} must be one of: ${schema.enum.join(', ')}`);
  } else if (schema.maxLength && value.length > schema.maxLength) {
    throw new Error(`${key} exceeds ${schema.maxLength} characters`);
  }
}
