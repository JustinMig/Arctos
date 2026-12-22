import {uploadAttachment} from '../server/text-attachments.js';
export const POST=request=>uploadAttachment(request,'platinum');
