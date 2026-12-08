# KnowledgeHub

KnowledgeHub lets a Blocks user keep private Collections of Documents and
ask grounded questions over them. This glossary covers the KnowledgeHub
backend service and the KnowledgeHub frontend feature.

## Language

### Collections

**Collection**:
A private, named group of Documents that belongs to exactly one Collection Owner.
_Avoid_: Workspace, folder, library, knowledge base

**Collection Owner**:
The Blocks user who created a Collection and is the only user who can see or change it.
An administrator has no extra access to Collections of other users.
_Avoid_: Owner (alone), creator, member

**Deleted Collection**:
A Collection that its Collection Owner removed. During the Restore Period, its Collection Owner can restore it as it was when it was deleted, with its Documents and Conversations; Deleted Documents stay deleted. After the Restore Period, everything in it becomes permanently deleted.
_Avoid_: Archived collection, purged collection, trashed collection

**Restore Period**:
The 30 days after a Collection is deleted, during which its Collection Owner can restore it. The period is the same for all users.
_Avoid_: Grace period, retention window, trash period

### Documents

**Document**:
One uploaded PDF, Markdown, or TXT source, as KnowledgeHub knows it inside one Collection.
_Avoid_: File, attachment, upload

**Original File**:
The exact bytes that the user uploaded for a Document, kept by FileService, not by KnowledgeHub.
_Avoid_: Source file, blob, attachment

**Upload Session**:
One attempt by a user to send the bytes of one Document to FileService before Registration.
_Avoid_: Session (alone), batch, upload job

**Registration**:
The step where KnowledgeHub accepts a finished Upload Session and records a trusted reference to its Original File.
_Avoid_: Finalize (in product language), import, commit

**Registered Document**:
A Document whose Registration is complete, in a Collection that is not deleted. Only Registered Documents show in the document list and the Collection count.
_Avoid_: Uploaded document, ready document

**Document List**:
The view of all Registered Documents in one Collection, where the Collection Owner uploads, finds, downloads, and deletes Documents.
_Avoid_: Repository, document repository, file list

**Deleted Document**:
A Document that its Collection Owner removed. It is gone for the user immediately, also from old answers, but its Original File can stay until File Cleanup is complete.
_Avoid_: Purged document, archived document

**File Cleanup**:
The follow-up step that moves the Original File of a Deleted Document out of active FileService storage.
_Avoid_: Purge, hard delete

### Processing

**Processing**:
All the work that makes a Registered Document searchable: text extraction, Chunk creation, and embeddings.
_Avoid_: Ingestion, indexing, parsing (for the whole work)

**Processing Job**:
One run of Processing for one Document. KnowledgeHub tries a failed Processing Job again a limited number of times by itself. When the Collection Owner retries a failed or cancelled Processing Job, a new Processing Job starts. A Document has at most one active Processing Job. Deleting the Document or its Collection cancels it.
_Avoid_: Task, worker job

**Worker**:
The separate KnowledgeHub process that runs Processing Jobs. The API only writes Processing Jobs; the API and the Worker share only the database, so the API keeps working while the Worker is stopped. Aspire starts one Worker; the API never starts one.
_Avoid_: Outbox, consumer, job runner, background task

**Ready Document**:
A Registered Document whose Processing is complete, so that it can be searched and cited. A Ready Document does not need a Summary.
_Avoid_: Processed document, indexed document

**Chunk**:
One piece of the text of a Document, with its location in the Original File (for example, a page).
_Avoid_: Passage, segment, fragment, evidence

**Summary**:
The automatic short description of one Document: one overview paragraph and three to five key points.
_Avoid_: Abstract, auto summary

### Asking

**Conversation**:
A saved sequence of questions and answers between a Collection Owner and KnowledgeHub, inside exactly one Collection. A Conversation can contain Ask and Research requests.
_Avoid_: Session, chat session, thread

**Ask**:
One question in a Conversation that gets a short answer with Citations.
_Avoid_: Chat, query, prompt

**Research**:
One request in a Conversation that gets a longer result: findings, Citations, limitations, and unanswered questions.
_Avoid_: Deep search, report

**Citation**:
The part of an answer that points to one specific Chunk as its support.
_Avoid_: Reference, source (alone), evidence
