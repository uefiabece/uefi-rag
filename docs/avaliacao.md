# Avaliação

`npm run eval` roda as perguntas de `eval/perguntas.jsonl` e grava o relatório em `eval/resultados/`. A aba **Avaliação** da interface lê o último relatório público.

## O conjunto

34 perguntas escritas à mão a partir da leitura dos documentos, não a partir do que a busca devolve (assim o gabarito não herda os acertos do sistema):

| Conjunto | Perguntas | De onde vêm |
|---|---|---|
| `publico` | 26 | PPCs do BC&T e da Biotecnologia, listas de opção limitada, regras de transição, planejamento de oferta 2026, documentação do UÉFIabecê |
| `privado` | 8 | ementas, planos de ensino e material de estudo dos repositórios privados; só roda localmente |

Os tipos cobrem fato simples, lista, comparação entre versões de PPC, **conflito** (pub-03: o próprio PPC 2023 do BC&T diz "480 horas" de opção limitada no texto e "32 créditos / 384 horas" no Quadro 3; a resposta certa aponta as duas) e **fora do acervo** (pub-22 a pub-24, que o sistema deve recusar; pub-24 pergunta a nota de corte do SiSU, assunto que o PPC menciona sem dar o número).

Cada item lista os documentos que contêm a resposta (`fontes`) e os fatos que a resposta precisa conter (`fatos`, grupos de alternativas; a comparação ignora acento, caixa e espaços, então "2 - 2 - 0 - 4" casa com "2-2-0-4").

## Métricas

**Recuperação**, sem LLM, para as três estratégias de busca:

- `hit@k`: algum dos k trechos devolvidos vem de um documento esperado.
- `MRR`: média de 1/posição do primeiro trecho certo.

**Respostas**, com o gerador configurado:

- *aprovada*: todos os fatos presentes, ao menos uma citação e nenhuma citação para fonte inexistente; nas perguntas fora do acervo, recusar sem inventar citação.
- *cita a fonte esperada*: alguma citação aponta para um documento do gabarito.
- *abstenção indevida*: disse que não sabia numa pergunta que o acervo responde.

A correção é por regra, como no [Recado bench](https://github.com/ArthurGaspar/pv-bench): previsível e auditável, ao custo de reprovar uma resposta certa escrita com outras palavras. Os relatórios guardam o texto de cada resposta para conferência manual.

## O que a avaliação já mudou

A primeira rodada de recuperação (26 perguntas públicas, 23 com resposta no acervo, bge-m3, k = 8) mostrou a busca híbrida **pior** que a vetorial pura:

| Busca | hit@1 | hit@3 | MRR |
|---|---|---|---|
| Vetorial | 83% | 100% | 0,91 |
| Híbrida (RRF, pesos iguais) | 57% | 91% | 0,76 |
| Léxica (OR entre termos, `ts_rank_cd`) | 30% | 52% | 0,46 |

O culpado era a parte léxica: um OR entre todos os termos, ordenado por `ts_rank_cd`, que não tem IDF e favorece trechos longos do PPC cheios de palavras comuns ("disciplinas", "horas", "curso"). Com pesos iguais no RRF, esse ruído empurrava para baixo os acertos da busca vetorial.

A correção foi ordenar a busca léxica primeiro pela **cobertura** (quantos termos distintos da pergunta o trecho contém) e só então por `ts_rank_cd`, o que equivale a uma transição suave de AND para OR:

| Busca | hit@1 | MRR |
|---|---|---|
| Léxica com cobertura | 57% | 0,72 |
| Híbrida, peso léxico 1 | 74% | 0,84 |
| Híbrida, peso léxico 0,5 (padrão) | 74% | 0,85 |
| Híbrida, peso léxico 0,3 | 78% | 0,88 |
| Vetorial | 83% | 0,91 |

A vetorial pura ainda vence por pouco nesta amostra, o equivalente a uma ou duas perguntas em 23. A híbrida continua sendo o padrão porque é ela que acerta as perguntas com código de disciplina e termos exatos (na primeira rodada, pub-07 e pub-08 ficaram em 1º lugar na híbrida e em 2º e 3º na vetorial), um tipo de pergunta pouco representado no conjunto público e comum no uso real. O peso 0,5 foi fixado antes de olhar o resultado de 0,3, para não ajustar o sistema às mesmas 23 perguntas que o medem. `LEXICAL_WEIGHT` no `.env` muda o peso.

Próximo passo natural: mais perguntas com códigos e nomes próprios no conjunto público, para que essa escolha deixe de depender de dois itens.

### Primeira rodada de respostas

Com um modelo gratuito via OpenRouter (`nvidia/nemotron-3-ultra-550b-a55b:free`, `OPENAI_BASE_URL=https://openrouter.ai/api/v1`), as 26 perguntas públicas:

| Métrica | Resultado |
|---|---|
| Respostas aprovadas | 81% (21 de 26) |
| Com todos os fatos do gabarito | 91% (21 de 23) |
| Citam o documento esperado | 74% |
| Abstenção correta fora do acervo | 100% (3 de 3) |
| Abstenções indevidas | 2 |
| Citações inválidas | 0 |
| Latência mediana | 14,7 s |

Das cinco reprovações, três (pub-03, pub-16, pub-20) têm os fatos certos mas nenhuma citação `[n]` válida: o modelo às vezes escreve `[Fonte 1 (p. 11)]`, formato que `parseCitations` não aceita, e a regra reprova. As outras duas são abstenções indevidas: pub-18 (prazo até a recuperação) e pub-21, cujo documento esperado nem chega à busca híbrida (só a vetorial o encontra). O prompt não foi ajustado para este modelo; a nota mede a aderência dele ao contrato de citações tal como está.

O plano gratuito do OpenRouter limita a 20 requisições por minuto e o pool de cada modelo `:free` é compartilhado. `google/gemma-4-31b-it:free` devolveu 429 em todas as chamadas no mesmo dia. Por isso o gerador compatível com a OpenAI repete a chamada com espera crescente ao receber 429/503.

## Estudo de custo (dezembro de 2026)

Pergunta: quanto custa uma consulta com Claude, e quanto dá para cortar sem perder qualidade? As 34 perguntas (`--set todos`, acervo inteiro, público e privado), uma rodada por configuração, pela Message Batches API. O custo por consulta da tabela é o **preço normal**, que é o que uma consulta pela API ou pela interface paga; o lote só barateou a medição pela metade.

| Configuração | Custo/consulta | Corte | Aprovação | Citações inválidas | Abstenção correta (fora do acervo) | Abstenções indevidas | Saída média (tokens) |
|---|---|---|---|---|---|---|---|
| **Antes**: Opus 5, k = 8, `max_tokens` 16000, esforço padrão | US$ 0,0449 | — | 85% (29/34) | 0 | 100% (3/3) | 2 | 828 |
| Opus 5, esforço `low`, `max_tokens` 2048 | US$ 0,0381 | −15% | 85% | 0 | 100% | 3 | 558 |
| **Depois (adotado)**: Sonnet 5, esforço `low`, `max_tokens` 2048 | US$ 0,0128 | −71% | 85% | 0 | 100% | 3 | 314 |
| Haiku 4.5, `max_tokens` 2048 | US$ 0,0047 | −90% | 85% · 82% na repetição | 0 | 100% | 3 · 1 | 182 |
| Haiku 4.5, k = 4 | US$ 0,0030 | −93% | 74% | 0 | 67%¹ | 4 | 177 |
| Sonnet 5, esforço `low`, k = 4 | US$ 0,0082 | −82% | 76% | 0 | 100% | 7 | 277 |

¹ Falso negativo do corretor: em pub-23 a resposta recusa ("Nenhuma delas contém informações sobre o cardápio"), mas a frase não casa com a expressão de abstenção. Fica registrado em vez de corrigido aqui, para não mexer na régua no meio da comparação.

Entrada média: 4.838 tokens no Opus e no Sonnet com k = 8 (8 trechos mais o grafo), 3.778 no Haiku, cujo tokenizador conta menos, e cerca de 2.100 a 2.700 com k = 4.

**O que se lê da tabela**

- **O modelo não é o gargalo.** Com k = 8, as quatro configurações reprovam **as mesmas cinco perguntas**. Quatro são falhas de busca (pub-09, pub-19, pub-21 e priv-05: o documento esperado não chega entre os 8 trechos da híbrida) e uma é a pergunta de conflito pub-03, que nenhum modelo resolve. Trocar o Opus pelo Haiku não reprovou nenhuma pergunta a mais.
- **Ruído de uma pergunta.** A mesma configuração do Haiku rodada duas vezes deu 29 e 28 aprovações. Diferenças de uma pergunta (3 pontos) não significam nada neste conjunto.
- **O teto de saída corta pouco no Opus.** Esforço `low` com `max_tokens` 2048 reduziu a saída em um terço, mas a entrada pesa metade do custo. Uma resposta foi cortada pelo teto (`stop_reason: max_tokens`), ainda assim aprovada.
- **k = 4 piora a qualidade, e o efeito se repete nos dois modelos.** Perdem pub-12, pub-18 e pub-25, com mais abstenções indevidas. O hit@4 da busca (24 de 31) quase empata com o hit@8 (25 de 31), e mesmo assim as respostas pioram: o hit@k só confere se *algum* trecho do documento certo aparece, e os fatos dessas perguntas estão espalhados por trechos de posição 5 a 8. Na linha de base, 23 das 34 respostas citam alguma fonte de número 8 ou 9. O k = 4 foi escolhido pela busca, antes de ver as respostas. Alavanca rejeitada.
- **Cache não se aplica.** O cache de prompt precisa de um prefixo fixo de no mínimo 512 tokens (Opus 5), 1024 (Sonnet 5) ou 4096 (Haiku 4.5). O `SYSTEM_PROMPT` tem cerca de 300, e as fontes mudam a cada pergunta. Um cache de respostas (mesma pergunta, mesmos filtros) economizaria 100% nas repetidas, mas o conjunto não tem pergunta repetida e a tabela `geracoes` não guarda perguntas, por desenho. Sem como medir a taxa de repetição, ficou de fora.
- **O reranker não foi testado.** Reordenar os trechos para usar k menor ataca o problema errado: o que falta são fatos de trechos mais abaixo, não a ordem dos primeiros.

**Ressalvas.** A correção é por regra (fatos e citações), não julga a qualidade da explicação; perguntas como priv-08 ("explique como o potencial de ação é gerado") passam em todos os modelos, mas o texto do Opus pode ser melhor que o do Haiku de um jeito que a regra não vê. Uma rodada por configuração, 34 perguntas. A busca destes números é sobre o acervo inteiro e não se compara com as tabelas acima, que eram só do público: com os repositórios privados indexados, a híbrida acerta o documento em 81% das perguntas no hit@8 (eram 96% só no público), e é aí que está o ganho de qualidade que sobra.

**Na prática.** Com US$ 5 por mês, o Opus 5 como estava paga cerca de 110 consultas, o Sonnet 5 com esforço `low` cerca de 390, e o Haiku 4.5 cerca de 1.060. As alavancas que valem são o modelo e o esforço. A busca continua com k = 8. O estudo inteiro (8 rodadas, contando um piloto de 3 perguntas) custou US$ 2,05 em lote.

Para usar o modelo e o esforço da tabela: `LLM_MODEL`, `LLM_EFFORT` e `LLM_MAX_TOKENS` no `.env` ([configuracao.md](configuracao.md)).

## Rodar

```bash
npm run eval                         # público, recuperação + respostas
npm run eval -- --no-answers         # só recuperação (sem chave de API)
npm run eval -- --set privado        # local; o resultado fica fora do git
npm run eval -- --set todos --batch --max-usd 1          # pela Batches API (metade do preço), não envia se a estimativa passar de US$ 1
npm run eval -- --model claude-sonnet-5 --effort low --max-tokens 2048 --k 8   # sobrescreve o .env só nesta rodada
npm run eval -- --resume msgbatch_...                    # recupera um lote já enviado (o processo caiu no meio)
LLM_PROVIDER=ollama npm run eval     # respostas com um modelo local
LLM_PROVIDER=openai OPENAI_BASE_URL=https://openrouter.ai/api/v1 LLM_MODEL=nvidia/nemotron-3-ultra-550b-a55b:free npm run eval   # modelo gratuito, chave do OpenRouter em OPENAI_API_KEY
```
