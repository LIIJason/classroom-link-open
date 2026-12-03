import { build } from 'electron-builder';
import address from '../student/platform-address.cjs';

const server = process.env.CLASSROOM_SERVER?.trim();
const config = server ? { extraMetadata: { classroomServer: address.platformOrigin(server) } } : {};
await build({ win: ['nsis'], x64: true, publish: 'never', config });
