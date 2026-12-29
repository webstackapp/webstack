// Starts the companion with one child, and says when the child runs. The test
// then kills this process. Arguments: the companion, and the params of `proc.start`.
import { CompanionClient } from '../../src/main/companion/client.ts'

const client = new CompanionClient(process.argv[2])
client.start()
await client.call('proc.start', JSON.parse(process.argv[3]))
console.log('started')
