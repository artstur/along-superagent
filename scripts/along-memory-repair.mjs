#!/usr/bin/env node
import { MemoryRepairError, memoryRepairStatusFromFile, prepareMemoryRepairFromFile } from '../lib/along-memory.js'

try {
  const [command, dataDir, requestFile, ...rest] = process.argv.slice(2)
  if ((command !== 'prepare' && command !== 'status') || !dataDir || !requestFile || rest.length)
    throw new MemoryRepairError('memory_repair_invalid_arguments')
  const result = command === 'prepare' ? prepareMemoryRepairFromFile(dataDir, requestFile) : memoryRepairStatusFromFile(dataDir, requestFile)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  if (result.status === 'skipped') process.exitCode = 1
} catch (error) {
  process.stderr.write('along-memory-repair: ' + (error instanceof MemoryRepairError ? error.message : 'memory_repair_operation_failed') + '\n')
  process.exitCode = 1
}
