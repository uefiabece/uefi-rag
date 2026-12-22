# Configuração

Três fontes de configuração, todas na raiz do repositório:

- `.env` — ambiente e segredos (copie de `.env.example`; não versionado);
- `corpus.config.json` — quais repositórios e arquivos entram no acervo;
- `conselho.config.json` — professores do conselho.

`server/src/config.ts` carrega o `.env` da raiz automaticamente (`process.loadEnvFile`), qualquer que seja o diretório de onde o comando foi chamado.

## Variáveis de ambiente

| Variável | Padrão | Efeito |
|---|---|---|
| `UEFI_ROOT` | `uefiRoot` do `corpus.config.json` | Pasta que contém os repositórios UÉFIabecê. Caminho relativo é resolvido a partir da raiz deste repositório. |
| `DATABASE_URL` | — | Se definida, usa Postgres (`pg`). Sem ela, PGlite em `data/pglite`. |
| `EMBED_PROVIDER` | `ollama` | `ollama` ou `openai`. |
| `EMBED_MODEL` | `bge-m3` (Ollama) / `text-embedding-3-small` (OpenAI) | Modelo de embedding. Mudar exige `npm run ingest -- --reset`. |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Usado para embeddings e para geração com `LLM_PROVIDER=ollama`. |
| `LLM_PROVIDER` | `anthropic` | `anthropic`, `openai` ou `ollama`. |
| `LLM_MODEL` | `claude-opus-5` / `gpt-5` / `qwen2.5:7b` | Modelo de geração, conforme o provedor. |
| `LLM_EFFORT` | padrão do modelo | `low`, `medium`, `high`, `xhigh` ou `max` (Anthropic, `output_config.effort`). Ignorado no Haiku 4.5. Veja o estudo de custo em [avaliacao.md](avaliacao.md#estudo-de-custo-dezembro-de-2026). |
| `LLM_MAX_TOKENS` | `16000` | Teto de saída por resposta; na Anthropic o raciocínio conta dentro dele. Resposta cortada termina com `stop_reason: max_tokens`. |
| `ANTHROPIC_API_KEY` | — | Necessária com `LLM_PROVIDER=anthropic`. |
| `OPENAI_API_KEY` | — | Necessária com `EMBED_PROVIDER=openai` ou `LLM_PROVIDER=openai` contra a API da OpenAI. Servidores compatíveis sem chave dispensam. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Endereço de qualquer API compatível com a da OpenAI: `https://openrouter.ai/api/v1`, `https://api.groq.com/openai/v1`, `http://127.0.0.1:11434/v1` (Ollama). Vale para geração e embeddings. |
| `PORT` | `8787` | Porta da API (sempre em `127.0.0.1`). Também é a porta que o servidor MCP procura. |
| `PUBLIC_ONLY` | — | `1` força todas as rotas a responder só com documentos públicos. |
| `LEXICAL_WEIGHT` | `0.5` | Peso da busca léxica no RRF. Ver [avaliacao.md](avaliacao.md). |
| `RAG_URL` | `http://127.0.0.1:$PORT` | Endereço da API usado por `mcp.ts` e pela integração Python. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | Liga os spans por etapa (OTLP/HTTP). Sem ela, nada é exportado. Ver [arquitetura.md](arquitetura.md#rastreamento-tracets). |
| `OTEL_EXPORTER_OTLP_HEADERS` | — | Cabeçalhos do exportador, como a autenticação do Langfuse (`Authorization=Basic <base64 de pk:sk>`). |
| `TRACES_LOCAL` | `1` | `0` desliga a gravação dos traces no banco (aba Observabilidade). Independe do OTLP. |
| `OTEL_CAPTURE_CONTENT` | — | `1` inclui a pergunta e a resposta nos spans. Os trechos recuperados nunca entram. |

## `corpus.config.json`

```jsonc
{
  "uefiRoot": "../../../UEFIabc",       // sobrescrito por UEFI_ROOT
  "repos": [
    { "name": "uefi-uefimcp-bct", "visibility": "publico" },
    { "name": "uefi-uefimcp-bm",  "visibility": "privado" },
    {
      "name": "uefi-context",
      "visibility": "publico",
      "kind": "ecossistema",            // seção "ecossistema", disciplina "Ecossistema UÉFIabecê"
      "include": ["README.md", "projects/**"]
    }
  ],
  "discover": ["uefi-uefimcp-*"],      // pastas de uefiRoot que entram sozinhas, como privado
  "extensions": [".md", ".txt", ".pdf"],
  "exclude": ["**/media/**", "**/scripts/**"],
  "maxPdfPages": 400
}
```

| Campo | Significado |
|---|---|
| `repos[].name` | Nome da pasta dentro de `uefiRoot`. Repositório ausente é listado como "não encontrado" na ingestão, sem erro. Uma entrada aqui tem precedência sobre `discover`. |
| `repos[].visibility` | `publico` ou `privado`. Privado é indexado localmente, mas nunca exportado. |
| `discover` | Globs de nomes de pasta em `uefiRoot`. Pastas que casam e não estão em `repos` entram como repositório de disciplina **sempre `privado`**. Para tornar um deles público (ou mudar `include`/`kind`), declare-o em `repos`. A ingestão lista os descobertos que tinham arquivos. |
| `repos[].kind` | `disciplina` (padrão) ou `ecossistema`. Repositórios de disciplina leem `config/subject.json` e derivam a seção da pasta em `content/`. |
| `repos[].include` | Globs relativos ao repositório. Padrão: `["content/**"]`. |
| `extensions` | Extensões aceitas (minúsculas, com ponto). |
| `exclude` | Globs aplicados ao caminho relativo dentro de cada repositório. |
| `maxPdfPages` | Páginas extraídas por PDF; o restante é ignorado e o documento recebe o diagnóstico de truncado. |

Globs suportam `**` (qualquer número de pastas) e `*` (qualquer coisa exceto `/`); a comparação ignora caixa.

### Estrutura esperada de um repositório de disciplina

```
uefi-uefimcp-<disciplina>/
  config/subject.json        { "subject_name": "...", "course_name": "..." }
  content/
    syllabus/   exams/   exercises/   notes/   bibliography/   flashcards/
```

A pasta imediatamente abaixo de `content/` vira a `section` do documento. Arquivos diretamente em `content/` ficam com `section = "outros"`.

## `precos.config.json`

Preço por milhão de tokens (entrada e saída, em USD) de cada `provedor:modelo`, usado para o custo por consulta (`server/src/cost.ts`):

```jsonc
{
  "moeda": "USD",
  "atualizado": "2026-06-24",
  "modelos": {
    "anthropic:claude-opus-5": { "entrada": 5, "saida": 25 }
  }
}
```

- `ollama` e modelos terminados em `:free` (OpenRouter) custam zero, sem entrada na tabela;
- o id devolvido pelo provedor pode ser mais específico que a chave (`claude-opus-5-20260401`): vale o prefixo mais longo, separado por `-`;
- modelo ausente fica **sem preço** (`null`), nunca zero. Para usar `LLM_PROVIDER=openai` com um modelo pago, acrescente a chave `openai:<modelo>` com o preço conferido na fonte;
- preço muda: atualize o arquivo e a data em `atualizado`. Custos já gravados em `geracoes` não são recalculados.

## `conselho.config.json`

```jsonc
{
  "padrao": ["neurociencia", "computacao", "historia"],   // convocados quando a pergunta não escolhe
  "grupos": [ { "id": "exatas", "nome": "Ciências exatas, naturais e da computação" } ],
  "professores": [
    {
      "id": "computacao",                 // único; usado na API, CLI e MCP
      "grupo": "exatas",                  // um dos grupos acima
      "area": "Ciência da Computação",    // como os colegas e a síntese se referem a ele
      "titulo": "Professor de Ciência da Computação",
      "cursos": "Bacharelado em Ciência da Computação",
      "repos": ["uefi-uefimcp-pd"],       // acervo da área; [] = sem acervo, perspectiva toda [geral]
      "lente": "como a questão aparece em representação, algoritmos e ..."
    }
  ]
}
```

Regras verificadas por `server/test/council.test.ts`:

- ids únicos, `grupo` existente, todos os ids de `padrao` existentes;
- todo item de `repos` existe em `corpus.config.json`;
- licenciaturas compartilhadas aparecem no campo `cursos` do professor da área.

A ordem de `professores` é a ordem de exibição e de geração.
