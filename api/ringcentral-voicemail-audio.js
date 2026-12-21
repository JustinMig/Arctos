import {legacyMode,routedAudio} from '../server/phone-transition.js';
import { serveLegacyAudio } from '../server/legacy-audio.js';

export const config = { maxDuration: 60 };
export const GET = request => legacyMode() ? serveLegacyAudio(request, 'voicemails') : routedAudio(request,'voicemails');
