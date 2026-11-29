# Glossary Map

## Contexts

- [KnowledgeHub](./docs/knowledgehub/GLOSSARY.md): private Collections of Documents and grounded questions over them (Python service and React feature)

## Relationships

- **KnowledgeHub → FileService**: KnowledgeHub keeps only a trusted reference to each Original File; FileService keeps the bytes.
- **KnowledgeHub → SystemService**: KnowledgeHub uses SystemService users as Collection Owners and checks their action permissions.
