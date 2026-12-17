import { serveLegacyAudio } from '../server/legacy-audio.js';

export const config = { maxDuration: 60 };
export const GET = request => serveLegacyAudio(request, 'recordings');
