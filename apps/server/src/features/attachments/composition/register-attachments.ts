import { AttachmentService } from "../storage/attachment-service.js";

/** Build the shared attachment service at its database-ready startup stage. */
export function createAttachmentServices(): AttachmentService {
  return new AttachmentService();
}
