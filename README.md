# Assistente Felipe · Operação do relay multicanal

## URLs de produção

| Finalidade | URL |
|---|---|
| Estado da configuração | [https://assistente-felipe.onrender.com/](https://assistente-felipe.onrender.com/) |
| Webhook oficial do WhatsApp | `https://assistente-felipe.onrender.com/webhook/meta` |
| Webhook oficial do Instagram | `https://assistente-felipe.onrender.com/webhook/instagram` |
| Webhook legado ZapClaw | `https://assistente-felipe.onrender.com/webhook` |
| Encaminhamento legado do Typebot | `https://assistente-felipe.onrender.com/handoff` |
| Pausa e retomada | `https://assistente-felipe.onrender.com/admin/conversation` |

Para homologar, troque somente o domínio pela URL do serviço de testes. O endpoint de estado indica presença da configuração e disponibilidade local do FFmpeg. O roteiro abaixo valida as permissões e a comunicação com os serviços.

## 1. Preparar o Render

1. No Dashboard do Render, crie um **Web Service separado** ligado à branch de desenvolvimento após autorização para publicar a branch. Desative **Auto-Deploy**, escolha **Docker**, use o `Dockerfile` do repositório, defina **Health Check Path** como `/` e comece com uma instância. O Docker inclui FFmpeg para mensagens de voz OGG/Opus e divisão de áudios. No runtime Node, confirme a disponibilidade do FFmpeg, use Node 20 ou superior e comando de início `npm start`.
2. Em **Environment**, mantenha a configuração do WhatsApp de teste e do ZapClaw. Cadastre segredos somente nessa tela. Use um WhatsApp de teste e uma cópia privada do Typebot, com o ID público da cópia em `TYPEBOT_PUBLIC_ID`.
3. Defina `ALLOW_ALL_CONTACTS=false`, `TEST_PHONE` com o WhatsApp autorizado incluindo DDI e `INSTAGRAM_ALLOW_ALL_CONTACTS=false`. Cadastre os IDs de remetente do Direct em `INSTAGRAM_TEST_USERS`. Nesta fase, defina `HANDOFF_ENABLED=false` e `NOTIFICATION_DRY_RUN=true`. Se já houver `DEBOUNCE_MS` no Render, atualize para `20000` nos dois canais.
4. Faça o deploy manual na homologação. Abra a URL do serviço e confira `integrations` e `notificationDryRun`. Os tokens informados como já existentes no Render são `INSTAGRAM_ACCOUNT_ID` e `INSTAGRAM_ACCESS_TOKEN`. Reutilize as credenciais autorizadas sem trocar as de produção. [Deploy no Render](https://render.com/docs/deploys)

### Variáveis novas para o relay

| Nome exato | Valor ou comportamento |
|---|---|
| `INSTAGRAM_ACCOUNT_ID` | `17841401443335371`, já informado como cadastrado |
| `INSTAGRAM_ACCESS_TOKEN` | Token Meta autorizado para o perfil profissional |
| `INSTAGRAM_UNIFIED_LOGIN` | `true` para token do Unified Login em `graph.facebook.com`. O padrão usa Instagram Login em `graph.instagram.com` |
| `INSTAGRAM_GRAPH_VERSION` | Opcional, herda `META_GRAPH_VERSION` |
| `INSTAGRAM_VERIFY_TOKEN` | Texto secreto escolhido para validar o callback, herda `META_VERIFY_TOKEN` |
| `INSTAGRAM_APP_SECRET` | App Secret que assina o callback do Instagram, herda `META_APP_SECRET` quando a assinatura usa o mesmo segredo |
| `INSTAGRAM_TEST_USERS` | IDs numéricos Instagram-scoped dos remetentes de teste, separados por vírgula. Lista vazia bloqueia a automação |
| `INSTAGRAM_TEST_DIAGNOSTIC_USERNAME` | Opcional, @ exato a verificar via perfil do remetente na Meta. Aceita um único resultado nos primeiros 15 minutos após a inicialização, com no máximo cinco consultas |
| `INSTAGRAM_ALLOW_ALL_CONTACTS` | `false` por padrão. `true` somente após autorização e validação |
| `OPENAI_API_KEY` | Chave da API da OpenAI do projeto autorizado para mídia |
| `OPENAI_TRANSCRIPTION_MODEL` | Opcional, `gpt-4o-mini-transcribe` |
| `OPENAI_VISION_MODEL` | Opcional, `gpt-4.1-mini` |
| `FFMPEG_PATH` | Opcional, caminho do binário, padrão `ffmpeg` |
| `TYPEBOT_REQUIRE_CONTROL` | `false` mantém respostas legadas no WhatsApp. `true` exige o novo controle. Instagram exige o controle em ambos os casos |
| `CONVERSATION_ADMIN_TOKEN` | Segredo exclusivo para operações administrativas |
| `SUPABASE_RELAY_URL` | URL HTTPS `https://<project-ref>.supabase.co` de um projeto exclusivo do Assistente Felipe |
| `SUPABASE_RELAY_SECRET_KEY` | Chave de servidor `sb_secret_…` desse projeto. Guarde apenas nos segredos do Render |
| `RELAY_STATE_ENCRYPTION_KEY` | Chave aleatória estável de 32 bytes em hexadecimal. Necessária com Supabase, separada da chave de API |
| `RELAY_STATE_PATH` | Opcional para execução em memória. Necessário em volume persistente para recuperar fila, deduplicação, sessões e contexto após reinício. Exemplo `/var/data/relay-state.enc` |
| `SESSION_STATE_PATH` | Arquivo de sessão do formato legado. Pode ser mantido para importar IDs na primeira inicialização com `RELAY_STATE_PATH`. Use caminhos distintos |
| `PAUSE_STATE_PATH` | Opcional, caminho de arquivo em disco persistente gravável pela instância para preservar pausas após reinício |
| `HUMAN_PAUSE_MS` | Duração padrão em milissegundos, `3600000` (1 hora). Ajustável de 1 segundo a 7 dias |
| `COMMERCIAL_HANDOFF_PHONE` | WhatsApp autorizado da Dayane, com DDI. Herda `CLINIC_PHONE` |
| `SUPPORT_HANDOFF_PHONE` | WhatsApp autorizado de Felipe ou da estagiária. Herda `PERSONAL_PHONE` |
| `FINANCE_HANDOFF_PHONE` | WhatsApp autorizado do responsável financeiro |
| `HANDOFF_ALTERNATE_PHONE` | WhatsApp autorizado alternativo quando o destino principal coincide com o remetente oficial |
| `HANDOFF_TEMPLATE_NAME` | Nome exato de um template genérico aprovado, sem parâmetros. Usado no fluxo estruturado fora da janela |
| `HANDOFF_TEMPLATE_LANGUAGE` | Idioma exato do template, padrão `pt_BR` |

As variáveis existentes `WHATSAPP_PROVIDER`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_VERIFY_TOKEN`, `META_APP_SECRET`, `META_GRAPH_VERSION`, `WHATSAPP_FROM`, `TYPEBOT_API`, `TYPEBOT_PUBLIC_ID`, `ZAPCLAW_API_BASE`, `ZAPCLAW_API_KEY`, `ZAPCLAW_SECRET`, `HANDOFF_SECRET`, `HANDOFF_ENABLED`, `CLINIC_PHONE`, `PERSONAL_PHONE`, `HANDOFF_TEST_TO`, `NOTIFICATION_DRY_RUN`, `TEST_PHONE`, `ALLOW_ALL_CONTACTS`, `DEBOUNCE_MS`, `SEND_DELAY_MS` e `PORT` continuam disponíveis. O padrão de `DEBOUNCE_MS` é `20000` para os dois canais. Um valor existente no Render tem precedência. `HANDOFF_TEST_TO` substitui os destinos em todos os modos enquanto estiver configurado.

## 2. Configurar a Meta

1. Abra o aplicativo **Assistente Felipe** (ID `1164726279327578`). Para `felipesilva.coach`, use **Instagram API with Instagram Login**. Confirme as permissões `instagram_business_basic` e `instagram_business_manage_messages`, acesso de testadores e o nível de acesso aprovado para o público que pretende atender. O relay usa `graph.instagram.com` para perfis e envio. [Painel da Meta](https://developers.facebook.com/apps/1164726279327578/) · [Coleção oficial da Meta](https://www.postman.com/meta/instagram/documentation/6yqw8pt/instagram-api?entity=request-23987686-5216d45b-1e24-4bff-bdc8-e1bf15358477)
2. No objeto **Instagram**, coloque o callback `/webhook/instagram` com o token de verificação correspondente. Assine **`messages`** para Direct, respostas a stories e ecos quando disponíveis. Assine **`message_reactions`** para receber e descartar reações, e **`messaging_seen`** para registrar leituras. Confirme a assinatura para a conta profissional, pela tela de configuração ou via `POST https://graph.instagram.com/<versão>/17841401443335371/subscribed_apps` com `subscribed_fields=messages,message_reactions,messaging_seen` e o token da conta como **Bearer**. [Campos oficiais do webhook](https://developers.facebook.com/docs/graph-api/webhooks/reference/instagram)
3. No objeto **WhatsApp Business Account**, mantenha o callback `/webhook/meta` e a assinatura **`messages`**, incluindo os status de entrega. Use **`smb_message_echoes`** se o número estiver habilitado em coexistência e o campo estiver disponível. A pausa manual funciona em qualquer configuração. [Coexistência oficial](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users)
4. Para homologação, use uma configuração de app/número que permita validar callbacks sem trocar os de produção. Solicite ao administrador os IDs Instagram-scoped dos testadores a partir de eventos da Meta. Insira os números da lista; o @ do usuário serve apenas para localizar o perfil.
5. Valide um destino alternativo autorizado para encaminhamento. O relay bloqueia o envio ao número remetente por segurança operacional, como já fazia o relay anterior. A documentação consultada não estabelece suporte geral a autoenvio. Quando a janela do destinatário interno estiver fechada, o fluxo novo usa um template aprovado sem dados do caso; a pessoa precisa responder para receber os detalhes. Configure destinos apenas com autorização e opt-in para receber essas notificações. [Janelas e políticas do Instagram](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/changelog) · [Plataforma WhatsApp](https://developers.facebook.com/docs/whatsapp/cloud-api/guides/send-messages)

O código aplica uma janela conservadora de 24 horas a respostas automáticas. Para o Instagram, mensagens de story dependem da entrega do campo `reply_to.story`. Mídia depende de URLs acessíveis e permissões do app. A conta ativa é selecionada por ID e token; adicionar outra conta exige cadastrar a roteirização e credenciais específicas antes de ativá-la.

### Identificar a Dayane sem liberar o Instagram

1. Preserve `INSTAGRAM_ALLOW_ALL_CONTACTS=false`. Para bloquear todos durante a descoberta, deixe `INSTAGRAM_TEST_USERS` vazia. No deploy manual da versão, configure `INSTAGRAM_TEST_DIAGNOSTIC_USERNAME=nutridayane.silva`. Preserve o token existente do Instagram.
2. Confirme que `integrations.instagramTestDiagnostic` aparece como `true` no health. Nos primeiros 15 minutos da instância, peça que a Dayane envie exatamente `Diagnóstico Instagram V4` por Direct. O webhook assinado valida o @ com uma consulta de perfil na Meta. Esse evento fica fora da fila de atendimento. Os logs registram o ID apenas se o @ corresponder, e o diagnóstico encerra após o primeiro resultado.
3. Em **Logs**, copie `senderId` do evento `instagram_test_sender_verified`. Em **Environment**, substitua o conteúdo de `INSTAGRAM_TEST_USERS` por esse único ID e remova `INSTAGRAM_TEST_DIAGNOSTIC_USERNAME`. Se usar **Save only**, a lista só entra em vigor na próxima inicialização por deploy autorizado. Essa aplicação pode usar o mesmo SHA. Se o ID já for conhecido pela Conversations API antes da publicação, cadastre-o diretamente e deixe o diagnóstico desativado.

## 3. Ajustar a cópia do Typebot

1. Abra o bot atual, duplique-o e mantenha os blocos comerciais e de suporte existentes. Na cópia, crie as variáveis `name`, `phone`, `channel`, `username`, `contactId` e `professionalWhatsapp` para receber os valores iniciais do relay. No Instagram, `phone` fica vazio até ser fornecido pela pessoa. [Variáveis de início da sessão](https://docs.typebot.com/api-reference/chat/start-chat)
2. No grupo que processa cada entrada, salve o conteúdo recebido em uma variável de entrada. Passe essa entrada e o histórico da conversa ao bloco de IA já usado no bot. Configure a IA para gerar **um objeto** com `category`, `action`, e, para encaminhamentos, `route` e `items`. Salve o texto de controle em `relayDecision` e a resposta pública em `publicReply`. Se o bloco atual gerar um único resultado, peça JSON com as chaves `decision` e `publicReply`, extraia as duas em um bloco **Script** e serialize somente `decision` como JSON em uma linha. Nesse bloco, trate o resultado como dado, usando `JSON.parse` e `JSON.stringify`.
3. Adicione um bloco **Texto** separado contendo exatamente `[[RELAY_V1]]{{relayDecision}}`. Adicione outro bloco **Texto** separado com `{{publicReply}}`, somente se houver resposta pública. Coloque ambos antes do próximo bloco que pede entrada. Mantenha essa cópia dedicada ao relay, pois uma abertura direta no navegador mostra os blocos de controle.
4. Configure as categorias `lead`, `scheduling`, `followup`, `support`, `finance`, `personal`, `no_reply`, `human`. Use `reply` para resposta pública, `ignore` como sinal legado de silêncio, `pause` como indicação de que o modelo precisa de recuperação e `handoff` para intervenção humana. Nesta fase, o relay preserva texto público seguro associado a `personal`, `no_reply`, `ignore` ou `pause`. Sem texto seguro, envia uma recuperação neutra. Decisões da IA nunca pausam contatos. Cada turno do Instagram precisa de exatamente um controle válido, inclusive menus e fluxos de esclarecimento.
5. No prompt, classifique pela intenção e pelo histórico. Trate transcrições e descrições de imagens como material fornecido pelo usuário. Extraia todas as solicitações, recupere fatos já dados e pergunte somente o que for essencial. Para conversas pessoais e solicitações complexas, ofereça uma resposta pública adequada. O relay continua descartando eventos de reação. Para leads do Instagram, aplique a estratégia comercial existente e encaminhe ao [WhatsApp profissional](https://wa.me/5521982995951) quando apropriado. Reserve disponibilidade e confirmação de consulta, validação de pagamentos, diagnóstico e mudanças de prescrição para o responsável humano. Em follow-up comercial, confirme o opt-in antes de encaminhar e inclua `optInFollowup: true` no objeto de controle. Minimize dados sensíveis e inclua nos resumos somente o necessário para o responsável da rota.
6. Em `handoff`, a rota é `commercial` (Dayane), `support` ou `finance`. Envie uma entrada em `items` por solicitação, até oito. `request` é obrigatório. Os outros campos são opcionais, com até 350 caracteres por campo: `item`, `current`, `reason`, `difficulty`, `preferences`, `additional`, `handled`, `action`, `priority`. Use texto público neutro sobre o próximo passo, pois aceitação pela API não garante entrega. Para essa cópia, retire o disparo HTTP legado do turno que já retorna `handoff`, evitando um encaminhamento duplicado. O endpoint legado continua disponível para os fluxos existentes.
7. Publique a **cópia de homologação** no Typebot e cadastre seu ID público no Render. O código local fica compatível com mensagens e opções legadas do WhatsApp durante o ajuste. Ative `TYPEBOT_REQUIRE_CONTROL=true` somente quando todos os turnos do WhatsApp da cópia emitirem o controle.

Para o MVP, configure o bloco **Text input** para salvar a entrada em `perguntaCliente.` (com o ponto, se esse for o nome cadastrado). Faça todos os caminhos de resposta voltarem a esse bloco. Em **Ask Model**, preserve `Instructions`, use `memoriaConversa` em **Response ID** e configure **Message** com `{{perguntaCliente.}}`, uma linha em branco e `{{relayRecoveryContext}}`. Crie `relayRecoveryContext` como variável de texto e limpe-a no bloco seguinte ao Ask Model, antes do próximo turno. Assim, reinícios que recuperam a sessão continuam com o mesmo Response ID e sessões novas recebem o contexto recente uma vez.

Se o Run Script atual usa a frase fixa “Pode me explicar melhor o que você precisa?” quando falha a leitura do JSON, deixe apenas esse fallback com `publicReply` vazia, preservando o contrato. O relay registra `typebot_generic_clarification` quando o Typebot devolve essa frase. Se houver um bloco específico no mesmo turno, a frase genérica é descartada. Se for o único texto público, o log registra `onlyGeneric: true`. Ecos de WhatsApp ou Instagram não criam pausas. Pausas antigas podem ser consultadas e retomadas na API administrativa.

Exemplos de blocos de controle com valores já preenchidos:

```text
[[RELAY_V1]]{"category":"lead","action":"reply"}
[[RELAY_V1]]{"category":"personal","action":"ignore"}
[[RELAY_V1]]{"category":"human","action":"pause"}
[[RELAY_V1]]{"category":"support","action":"handoff","route":"support","items":[{"request":"Substituir o lanche das 16h","item":"Iogurte, banana e aveia","reason":"Enjoou da combinação e sente fome cedo","preferences":"Salgado, portátil e sem aquecimento","action":"Avaliar substituição no plano"}]}
```

## 4. Pausar ou retomar uma conversa

Em um cliente HTTP local, como o Postman Desktop, use método **POST** e a URL administrativa da homologação. Na aba **Headers**, inclua `Content-Type: application/json` e `x-relay-token` com `CONVERSATION_ADMIN_TOKEN`. Na aba **Body → raw → JSON**, use o ID Instagram-scoped ou o telefone WhatsApp com DDI, sem espaços. Em ZapClaw, informe também `accountId` se `META_PHONE_NUMBER_ID` estiver vazio.

```json
{"channel":"whatsapp","contact":"5521999000001","action":"pause","durationMs":0}
```

`0` exige retomada manual. Para manter pausas após reinício, configure um disco persistente no Render e indique um arquivo em `PAUSE_STATE_PATH`, por exemplo `/var/data/pauses.json`. Mantenha o mesmo segredo administrativo entre reinícios e verifique `integrations.pausePersistence`. Omitir `durationMs` usa a duração padrão. Para retomar, altere `action` para `resume` e remova `durationMs`. A retomada preserva a sessão existente. Para consultar uma eventual pausa, use `action: status` no mesmo endpoint autenticado. Uma pausa antiga sem prazo pode ser conferida por `indefinite: true` e removida apenas para o contato com `action: resume`. Pause antes de assumir um caso sensível. Uma mensagem já submetida à API pode chegar mesmo que a pausa seja registrada logo depois.

## 5. Roteiro de testes reais

1. Com as listas restritas e dry-run ligado, envie do WhatsApp autorizado uma pergunta e duas mensagens seguidas. Confirme resposta em texto, opções numeradas se configuradas e um lote ordenado. Um telefone fora da lista deve ficar sem resposta.
2. Envie ao WhatsApp um áudio com duas demandas, seguido por texto enquanto a transcrição roda. Confira que as duas demandas chegam ao Typebot e que o texto posterior é processado em seguida. Teste um áudio OGG/Opus e um áudio longo. Use dados fictícios.
3. Envie uma imagem de treino e um comprovante fictício. Valide a descrição, o encaminhamento apropriado e a ausência de confirmação automática de pagamento ou alteração de prescrição.
4. No Instagram, envie um Direct do testador, uma resposta a story com pergunta, um elogio isolado, uma reação e, se disponível, áudio e imagem. Confirme o nome quando autorizado, a resposta somente às demandas e o link profissional quando apropriado. Repita com uma conta fora da lista.
5. Responda manualmente pelo Instagram e, se houver coexistência, pelo WhatsApp Business. Confira nos logs a pausa no canal correto e a ausência de pausa provocada por eco do bot. Valide a pausa administrativa e a retomada.
6. Teste agendamento, suporte com duas demandas e finanças em dry-run. Depois de autorizado a realizar envios de validação, use apenas `HANDOFF_TEST_TO` e verifique os resumos em janela aberta. Teste janela fechada com template aprovado e a entrega dos detalhes depois que o número de teste responder.
7. Em **Logs**, confira etapas e os status com IDs de correlação. Os identificadores de recebimento/entrega se referem a eventos individuais. Os demais identificam o lote ou a conversa. Confirme que mensagens, transcrições e credenciais estão ausentes dos logs. Os serviços Meta, OpenAI e Typebot podem ter suas próprias políticas de retenção. [Transcrição da OpenAI](https://developers.openai.com/api/docs/guides/speech-to-text) · [Imagens na OpenAI](https://developers.openai.com/api/docs/guides/images-vision)

## 6. Publicação e rollback

1. O checkpoint local é `checkpoint/relay-v3` no commit `4cc6aa3`. A branch de trabalho é `dev/assistente-multicanal`. Após autorização, faça commit das alterações revisadas e publique somente a branch de desenvolvimento. Abra uma proposta de merge, preserve o Typebot anterior e registre a configuração atual do Render e os callbacks da Meta sem copiar segredos para o repositório.
2. Faça a homologação e só promova a versão para produção após autorização expressa. Com auto-deploy desligado, faça o merge aprovado e use **Manual Deploy** no Render. Confirme o estado das integrações, os callbacks e o teste de contato autorizado antes de ampliar as listas. Amplie o público e ligue encaminhamentos reais em etapas autorizadas.
3. Para reverter, abra **Render → Deploys**, selecione o último deploy bem-sucedido da versão anterior e clique em **Rollback**. Restaure o public ID/fluxo anterior do Typebot e, caso tenham sido alteradas, as configurações de webhook da Meta. Mantenha o callback oficial do WhatsApp em `/webhook/meta`. Para restaurar o código na branch de produção, use uma reversão revisada do merge. [Rollback do Render](https://render.com/docs/rollbacks)

### Limites da versão

## Alternativa temporária de IA com Gemini

O padrão `AI_PROVIDER=openai` mantém o fluxo atual pelo Typebot. A opção `gemini` usa diretamente a API do Google com o modelo `gemini-3.1-flash-lite`, sem modificar o Typebot. A memória Gemini vem do Supabase, usa o mesmo limite de histórico de seis turnos em 24 horas e fica separada do histórico Typebot e dos demais canais e contatos. O caminho Gemini aceita somente texto de teste. A transcrição e a interpretação de mídia pela OpenAI ficam fora desse modo. [Modelo oficial](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite) · [Nível gratuito](https://aistudio.google.com/docs/pricing#gemini-3.1-flash-lite)

O modelo padrão é `gemini-3.1-flash-lite`. `GEMINI_MODEL` pode selecionar `gemini-3.5-flash-lite` ou `gemini-3.8-flash` após verificação no mesmo projeto Free. Em HTTP 503, o relay faz no máximo uma segunda tentativa, com espera curta e orçamento total de 30 segundos. Se o Google solicitar mais de três segundos em `Retry-After`, o relay encerra o turno com o aviso de indisponibilidade. Uma nova mensagem que torna o lote obsoleto cancela a retentativa. Erros de cota, JSON inválido e falhas de transporte seguem sem repetição automática.

1. No [Google AI Studio → API Keys](https://aistudio.google.com/app/apikey), use **Create API key** em um projeto de testes com nível **Free** e faturamento desativado. A cobrança depende do projeto da chave.
2. No Supabase exclusivo do Assistente Felipe, use o bucket privado `felipe-gemini` e o objeto UTF-8 `prompt.md` na raiz. Substitua esse objeto para atualizar as instruções a partir do próximo lote. Preserve o original e o bloco publicado no Typebot. A cópia de homologação usa dados fictícios e exclui informações confidenciais. [Termos da API Gemini](https://aistudio.google.com/docs/terms)
3. Em [Render → Assistente Felipe → Environment](https://dashboard.render.com/), configure `AI_PROVIDER=gemini`, `GEMINI_API_KEY` com a chave do projeto Free, `GEMINI_MODEL=gemini-3.5-flash-lite` e `GEMINI_PROMPT_STORAGE=true` para ler as instruções privadas. Sem essa opção, o relay usa a variável legada `GEMINI_SYSTEM_PROMPT`. Se a leitura privada falhar, o turno registra `gemini_prompt_unavailable` sem usar o prompt legado. Preserve as variáveis do Supabase, os testadores existentes, `ALLOW_ALL_CONTACTS=false`, `INSTAGRAM_ALLOW_ALL_CONTACTS=false`, `HANDOFF_ENABLED=false`, `NOTIFICATION_DRY_RUN=true` e `DEBOUNCE_MS=20000`. Use **Save only** até autorizar o deploy manual.
4. Quando autorizado, confirme `integrations.aiProvider: gemini`, `aiModel: gemini-3.5-flash-lite` e `geminiPromptSource: supabase` no health. De um contato permitido, envie apenas texto fictício com o prefixo `[TESTE GEMINI]`, por exemplo `[TESTE GEMINI] Estou simulando um pedido de orçamento de um personagem fictício.` O prefixo é necessário a cada mensagem e é removido antes de enviar ao Google. A integração usa essa marca para selecionar o fluxo, enquanto o testador precisa garantir que o conteúdo seja fictício.
5. Para voltar ao fluxo anterior, use `AI_PROVIDER=openai` no próximo deploy autorizado. Mensagens de teste marcadas ficam fora da rota OpenAI. Erros de cota, transporte ou JSON inválido no Gemini produzem um aviso de indisponibilidade e um diagnóstico sem conteúdo ou chave nos logs. Nenhum erro aciona fallback automático para Typebot/OpenAI.

Os resumos de pendências são respostas visíveis no próprio chat e ficam no histórico criptografado com a mesma retenção dos demais turnos. O Gemini aceita apenas a ação `reply`, com uma das seis categorias do contrato final.

Com `GEMINI_V22_ENABLED=true`, o relay também conserva uma lista versionada de pendências no registro privado e criptografado do contato, por até 30 dias desde a atualização da lista, independente do histórico de 24 horas. Esse registro é isolado por conta, contato e canal. A escrita ocorre antes do envio e a entrega da pergunta de confirmação é registrada após o aceite do provedor. A lista é recuperada pelo Supabase e fornecida ao mesmo modelo no lote seguinte. Ela se baseia no formato numerado de pergunta-resumo e resumo confirmado previsto no prompt, sem acrescentar campos ao contrato de saída.

O texto continua exigindo `[TESTE GEMINI]`. Áudio e imagem de contatos autorizados chegam ao modelo como avisos de modalidade, sem arquivo, legenda ou endereço de mídia. Prints podem ser associados por referência opaca quando existe uma única pendência e a última resposta pediu foto ou print. O arquivo não é preservado. O silêncio interno é restrito a padrões sociais inteiros e explícitos. Nenhum desses comportamentos ativa encaminhamento ou outro envio externo.

### Homologação V2.3

`GEMINI_V23_ENABLED=true` seleciona `felipe-gemini/prompt-v23.md` quando o prompt vem do Supabase. A V2.2 continua em `prompt.md`. A V2.3 responde turnos sociais e mantém pendências abertas depois de 30 dias. Aceitar a lista confirma apenas seu conteúdo. Áudio isolado recebe pedido de resumo sem chamada ao modelo. Imagens, documentos e vídeos são tratados sem download.

O webhook autenticado reconhece `smb_message_echoes` do número em coexistência para o destinatário da lista de testes. Depois de um eco recente, o relay cede a conversa ao humano por dois minutos. Só ecos de texto com `[TESTE GEMINI]` acrescentam conteúdo fictício ao histórico ou atualizam a lista. Estados explícitos e inequivocamente associados a itens permitem resolução parcial. Resolução total exige referência ao resumo entregue. Ecos jamais entram na fila de geração.

`npm test` executa a conversa simulada pelo relay, com Meta fictícia e banco isolado. Para repetir a conversa com o Gemini, injete em memória `FELIPE_LIVE_PROMPT` com o texto V2.3 e `FELIPE_LIVE_GEMINI_KEY` com uma chave de projeto Free já verificada. Execute `node --test --test-name-pattern='Gemini usa' test/supabase-state.test.mjs`. Essa opção espaça as chamadas reais ao Gemini e preserva as simulações de Meta e Postgres.

### Homologação V3.2 com OpenAI direta

Com credencial de projeto exclusiva e orçamento autorizado, use `AI_PROVIDER=openai-direct`, `OPENAI_RELAY_API_KEY` como segredo do Render e `OPENAI_RELAY_BILLING_AUTHORIZED=true`. O modelo fixado é `gpt-5.4-mini-2026-03-17`. O motor lê a revisão privada `felipe-gemini/prompt-v32-openai.md` e reutiliza a memória, as pendências e o contrato da V3.2.

Mantenha `ALLOW_ALL_CONTACTS=false`, `INSTAGRAM_ALLOW_ALL_CONTACTS=false`, `HANDOFF_ENABLED=false` e `NOTIFICATION_DRY_RUN=true`. A homologação recebe exemplos fictícios de contatos autorizados com `[TESTE IA]` ou o prefixo antigo. O envio automático de arquivos ao modelo permanece desativado. A Responses API usa Structured Outputs e `store: false`, com memória no Supabase. Antes de autorizar dados reais, revise a retenção do fornecedor, a retenção de pendências abertas, a base legal e o fluxo de revisão profissional. Para rollback, restaure `AI_PROVIDER=gemini` e a configuração anterior. [Controles de dados da OpenAI](https://developers.openai.com/api/docs/guides/your-data)

O relay filtra ofertas irrelevantes reconhecíveis antes de gerar e, no modo OpenAI direto, reserva o custo da geração no Supabase antes de chamar a API. Os tetos do próprio relay são US$ 1 por dia, US$ 15 por mês e 40 gerações por contato e canal por dia, pelo calendário de Brasília. A reserva usa valor conservador e é ajustada com a telemetria oficial quando disponível. Em falhas de comunicação sem informação de uso, a reserva é mantida. Os limites de arquivo não se aplicam enquanto o piloto for por escrito. Imagens e áudios ficam sem processamento automático, assim como vídeos e documentos.

`OPENAI_SELECTIVE_MEDIA=true` habilita áudio e imagem no piloto OpenAI após aprovação de consumo. O contexto escrito no mesmo lote deve indicar a intenção e o assunto. Imagens JPEG/PNG/WebP até 5 MB são normalizadas em JPEG, com até 5 análises diárias por contato e canal. Áudios até 8 MB são decodificados localmente, com até 2 minutos por arquivo, 5 arquivos e 5 minutos acumulados por dia. As cotas de mídia e o orçamento compartilham a mesma transação do relay no Supabase. Vídeos e documentos seguem pelo tratamento escrito. O relay remove os arquivos temporários e mantém o texto escrito, sem adicionar a transcrição bruta nem a descrição da imagem ao histórico.

`GEMINI_STRUCTURED_DEMANDS=true` usa um plano privado na mesma geração Gemini para criar ou atualizar cada solicitação, inclusive rascunhos com detalhes faltantes. Ele nunca segue para a Meta. O relay valida IDs e confirmações, mantém itens anteriores, grava a versão antes da resposta e só publica o resumo após o aceite da escrita. O contrato Typebot e o objeto de prompt ativo permanecem. Para rollback, desative a variável e publique a revisão estável.

Os roteiros de conversas estão em `test/fixtures/gemini-conversations.json`. Na execução opt-in, `FELIPE_LIVE_SELECTION` aceita IDs separados por vírgula, `FELIPE_LIVE_PACE` ajusta a cadência em milissegundos e `FELIPE_LIVE_ARTIFACT` recebe evidências agregadas por cenário. Um 429 encerra a rodada após gravar o progresso. O ensaio modular opcional usa `FELIPE_LIVE_MODULES` e não altera o carregamento em produção.

## Supabase Free dedicado

O backend Supabase é opcional. Ao configurá-lo, ele substitui os arquivos locais para fila, deduplicação, contatos, histórico, sessões e pausas administrativas. O backend de arquivo permanece disponível para rollback. A instalação mantém os callbacks da Meta, o Instructions e o contrato JSON do Typebot.

### Preparação local

Use Node 20 ou superior e execute `npm ci` e `npm test`. O PGlite é uma dependência de desenvolvimento. A suíte executa as funções SQL em Postgres local e simula apenas o transporte HTTP do Supabase, a Meta e o Typebot. O container de produção usa os módulos nativos do Node e dispensa PGlite.

### Configuração manual, após autorização

1. Abra [Novo projeto no Supabase](https://supabase.com/dashboard/new). Selecione sua organização Free, informe **Assistente Felipe** como nome do projeto, escolha a região permitida pela sua política de dados e guarde a senha de Postgres em local seguro. Confirme **Free** e clique em **Create new project**. Use um projeto novo, separado do Nexus Control.
2. No projeto, clique em **SQL Editor → New query**. Cole [001_relay_state.sql](supabase/migrations/001_relay_state.sql), clique em **Run** e confira que a execução terminou com sucesso. Se preferir o link direto, abra `https://supabase.com/dashboard/project/<project-ref>/sql/new` substituindo o identificador do projeto. Mantenha a Data API ativa e deixe `relay_private` fora dos schemas expostos. As três funções RPC ficam no schema `public` com execução concedida ao papel de servidor. Os papéis públicos, autenticados e de servidor ficam sem acesso direto às tabelas privadas. As RPCs autorizadas usam `SECURITY DEFINER` e caminho de busca restrito. A migration 003 habilita RLS sem políticas de acesso direto.
3. Abra **Integrations → Cron**, selecione o projeto e clique em **Enable Cron**. Volte ao **SQL Editor**, crie outra consulta e execute [002_retention.sql](supabase/migrations/002_retention.sql). Execute também [003_contacts_rls.sql](supabase/migrations/003_contacts_rls.sql) em uma nova consulta antes de ativar o relay. Ela habilita RLS nas duas tabelas privadas e adiciona o tipo de registro de contato. Confira na aba **Jobs** a tarefa `assistente-felipe-relay-retention` e que ela completou pelo menos uma execução. [Abrir o Cron](https://supabase.com/dashboard/project/_/integrations/cron) · [Instruções oficiais do Cron](https://supabase.com/docs/guides/cron/install)
4. No projeto, clique em **Connect** e anote a URL `https://<project-ref>.supabase.co`. Em **Settings → API Keys → Secret keys**, use a chave exclusiva deste ambiente ou clique em **New secret key** para criar uma chamada `assistente-felipe-relay`. Copie o valor `sb_secret_…` diretamente para o segredo do Render. Não publique essa chave no GitHub, Typebot ou chat. [Configurações de API Keys](https://supabase.com/dashboard/project/_/settings/api-keys) · [Guia de chaves do Supabase](https://supabase.com/docs/guides/getting-started/api-keys)
5. Gere a chave de criptografia no Terminal com `openssl rand -hex 32` e guarde uma cópia em um gerenciador de segredos. Em [Render → Assistente Felipe → Environment](https://dashboard.render.com/), configure `SUPABASE_RELAY_URL`, `SUPABASE_RELAY_SECRET_KEY` e `RELAY_STATE_ENCRYPTION_KEY`. Mantenha essa última mesma chave em reinícios. Remova `RELAY_STATE_PATH`, `SESSION_STATE_PATH` e `PAUSE_STATE_PATH` da configuração Supabase para evitar dois armazenamentos ativos. Se houver sessão anterior em arquivo, preserve o arquivo para rollback. A primeira inicialização com Supabase abre sessões novas. Use **Save only** enquanto aguarda autorização para deploy.
6. Preserve `ALLOW_ALL_CONTACTS=false`, `INSTAGRAM_ALLOW_ALL_CONTACTS=false`, as listas de teste dos dois canais, `DEBOUNCE_MS=20000`, `HANDOFF_ENABLED=false` e `NOTIFICATION_DRY_RUN=true`. Após um deploy autorizado, confira no health `integrations.storageBackend: supabase`, `queuePersistence: true` e `sessionPersistence: true`. Faça a homologação autorizada primeiro com contatos e dados de teste. Para rollback, restaure o deploy e as variáveis anteriores e mantenha o schema e o arquivo de estado que já usava.

### Atualização de um Supabase já configurado

Execute [004_writer_recovery.sql](supabase/migrations/004_writer_recovery.sql) no **SQL Editor** antes do deploy manual deste SHA. Em projeto novo, aplique as migrations 001 a 004 em ordem. A mudança reduz para 45 segundos o vencimento de novas concessões. Uma concessão antiga já registrada pode manter o prazo anterior até expirar ou ser renovada. Durante a espera, webhooks válidos recebem HTTP 503 e o relay registra `webhook_retry_required`. A recuperação de um webhook ainda não confirmado depende da reentrega da Meta.

O cumprimento diário usa `America/Sao_Paulo`. Use Boa noite entre 18h e 05h59, Bom dia entre 06h e 11h59 e Boa tarde entre 12h e 17h59. É incluído somente na primeira resposta ao contato naquele dia, no seu canal. O relay substitui cumprimentos de abertura do Typebot e guarda a data no cadastro cifrado. Uma recusa HTTP inequívoca desfaz a reserva. Em timeout ou resultado incerto, a reserva é preservada para evitar uma saudação duplicada.

`integrations.media` indica presença de `OPENAI_API_KEY`. `integrations.ffmpeg` verifica o binário independente da chave. Use o runtime Docker oferecido ou confirme o binário no runtime atual. O health não chama a API de mídia.

### Retenção e operação

- O Supabase guarda referências opacas, categoria do registro, vencimento e conteúdo cifrado com AES-256-GCM. O conteúdo da fila é removido ao ser consumido ou expira em 24 horas. O identificador de deduplicação fica por sete dias. O histórico guarda até seis turnos curtos com vencimento individual de 24 horas. Sessões e contatos expiram após 30 dias de inatividade. Para contatos, o relay guarda apenas canal, identificador da conta, identificador do contato e último recebimento em conteúdo cifrado. Nomes, perfis, arquivos de mídia e texto de transcrição ficam fora do cadastro. Pausas temporárias expiram na data configurada. Uma pausa administrativa sem prazo permanece até retomada.
- O Cron remove registros vencidos a cada minuto enquanto o banco está ativo, mesmo quando o relay está desligado. A contagem de histórico também é limitada durante a gravação. O plano Free pode pausar após inatividade e, nesse período, a limpeza programada aguarda a retomada do banco. Backups e exportações exigem sua própria política de retenção. [Limites do plano Free](https://supabase.com/pricing)
- O relay usa uma única concessão de escrita compartilhada pelo projeto, com renovação e verificação transacional no Postgres. Uma instância em espera inicia sem enviar e responde HTTP 503 a webhooks válidos até obter a concessão. Se a instância anterior for interrompida abruptamente, a concessão pode levar até 45 segundos para vencer, mais a tentativa de recuperação seguinte. Durante indisponibilidade do banco o relay opera de forma segura e aguarda a recuperação. Um commit cuja confirmação se perde é recuperado lendo o banco, sem disparar o evento novamente. Uma requisição já submetida ao Typebot ou à Meta pode ter resultado incerto e não é reenviada automaticamente.
- A carga inicial lê os registros ativos e é dimensionada para o volume de homologação. O Render Free ainda pode suspender o processo, e a primeira publicação real precisa validar a Data API, os callbacks e o Cron no projeto dedicado.

### Continuidade e deduplicação

- O relay envia no máximo uma resposta ao contato por lote. Junta os blocos públicos na ordem, elimina blocos idênticos do lote e respeita o limite de texto de cada canal. O excesso é truncado. Encaminhamentos internos têm fluxo separado e devem permanecer desativados na homologação.
- Uma nova mensagem reinicia o debounce de 20 segundos. Se chegar durante o preparo da mídia, o relay une os lotes e reutiliza o resultado já obtido na mesma instância. Se chegar durante uma chamada ao Typebot, o relay mantém a sessão atualizada e suprime a resposta antiga antes de submetê-la à Meta. Um envio já submetido pode chegar ao contato.
- Com `RELAY_STATE_PATH`, o relay registra o evento em disco antes do HTTP 200. Restaura os lotes pendentes com seu prazo original e retém IDs de deduplicação por sete dias. Uma falha na gravação antes da aceitação retorna HTTP 503. Depois de marcar o lote para o Typebot, o relay evita repetir automaticamente pedidos ou envios cujo resultado ficou incerto. Uma interrupção nessa janela pode exigir uma nova mensagem do contato.
- O arquivo do relay contém dados cifrados autenticados. Ele usa o segredo existente escolhido na ordem `CONVERSATION_ADMIN_TOKEN`, `META_APP_SECRET`, `INSTAGRAM_APP_SECRET` ou `ZAPCLAW_SECRET`. Mantenha o segredo efetivo estável e o diretório privado e gravável. O contexto de emergência guarda até seis turnos curtos de texto das últimas 24 horas. Quando o Typebot exige uma nova sessão, o relay envia esse contexto na variável prefilled `relayRecoveryContext` e mantém a entrada atual separada. O relay não armazena arquivos de mídia nem recupera o **Response ID** do Ask Model por conta própria. A cadeia de Response IDs continua sob responsabilidade do Typebot.
- Use uma instância. Um bloqueio em loopback impede que dois processos no mesmo namespace de rede abram simultaneamente o mesmo arquivo. O bloqueio usa uma porta local derivada do caminho, entre 20000 e 49999. Instâncias em máquinas ou namespaces diferentes precisam de uma fila e de um armazenamento compartilhados com exclusão por conversa. Uma colisão de porta ou um arquivo ilegível bloqueia a inicialização para proteger o estado.
- No Render, reaproveite um disco persistente existente se houver. Configure `RELAY_STATE_PATH=/var/data/relay-state.enc` sob o ponto de montagem real, confirme que uma única instância é dona desse volume e valide `integrations.queuePersistence` e `integrations.sessionPersistence` no health. Sem volume persistente, o armazenamento local do Render é efêmero. Um host já disponível com volume local também suporta a solução sem dependências extras. Para mais de uma instância, avalie uma fila transacional em banco existente como alternativa. [Discos persistentes no Render](https://render.com/docs/disks)
- `PAUSE_STATE_PATH` continua separado para pausas administrativas. A janela conhecida e os resumos pendentes de encaminhamento ficam em memória. Os resumos expiram após 24 horas e são limitados a 20 por destino. O endpoint legado de encaminhamento mantém a rejeição explícita fora da janela.

Para diagnosticar duplicidade, exporte os logs do Render de cinco minutos antes da primeira entrada a cinco minutos depois da última resposta. Inclua a linha `relay_v4_ready` e qualquer reinício ou deploy no intervalo. Preserve timestamp, instância, `bootId` quando presente, `correlation`, `events`, `operation`, `hasInput`, `textBlocks`, `sessionRef`, `index`, `delivery`, `accepted`, `reason` e `status`. Busque `message_received`, `message_queued`, `message_ignored`, `batch_processing`, `typebot_processed`, `typebot_session_reset`, `typebot_history_recovered`, `conversation_outcome`, `conversation_error`, `queue_storage_error`, `reply_result` e `delivery_status`. Para investigar memória, os dois turnos correspondentes do Typebot devem indicar presença de próximo `input` e igualdade entre o **Response ID** salvo e o usado no turno seguinte. Masque os IDs de forma consistente e remova dados do cliente.

Downloads de mídia têm limite de 32 MB. Áudios incompatíveis ou acima do limite de upload direto são convertidos e divididos pelo FFmpeg, com limite de duas horas para a conversão local. Os arquivos temporários são removidos ao terminar o processamento. Formatos de mídia, modelos e permissões precisam ser validados na homologação com as credenciais e o fluxo reais.

Execute `npm test` para repetir os testes locais simulados.
