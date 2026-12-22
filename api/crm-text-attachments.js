import {downloadAttachment,uploadAttachment} from '../server/text-attachments.js';
export const POST=request=>uploadAttachment(request,'arctos');
export const GET=downloadAttachment;
