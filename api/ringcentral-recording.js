import { serveLegacyAudio } from '../server/legacy-audio.js';

export const GET = request => serveLegacyAudio(request, 'recordings');
