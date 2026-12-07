import { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { scrypt, randomBytes, timingSafeEqual } from 'crypto';
import { promisify } from 'util';
import { TRPCError } from "@trpc/server";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, protectedProcedure, router } from "./_core/trpc";
import { z } from "zod";
import * as db from "./db";
import { updateUserWeight } from "./db";
import { invokeLLM } from "./_core/llm";
import { buildPersonaPrompt } from "./persona";
import { sdk } from "./_core/sdk";

const scryptAsync = promisify(scrypt);

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const buf = await scryptAsync(password, salt, 64) as Buffer;
  return `${buf.toString('hex')}.${salt}`;
}

async function verifyPassword(storedHash: string, supplied: string): Promise<boolean> {
  const [hashed, salt] = storedHash.split('.');
  const hashedBuf = Buffer.from(hashed, 'hex');
  const suppliedBuf = await scryptAsync(supplied, salt, 64) as Buffer;
  return timingSafeEqual(hashedBuf, suppliedBuf);
}

export const appRouter = router({
  system: systemRouter,
  
  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.cookie(COOKIE_NAME, '', { ...cookieOptions, maxAge: 0 });
      return { success: true } as const;
    }),
    register: publicProcedure
      .input(z.object({
        name: z.string().min(1, "Nome é obrigatório"),
        email: z.string().email("Email inválido"),
        password: z.string().min(6, "Senha deve ter no mínimo 6 caracteres"),
      }))
      .mutation(async ({ ctx, input }) => {
        const existing = await db.getUserByEmail(input.email);
        if (existing) {
          throw new TRPCError({ code: "CONFLICT", message: "Email já cadastrado" });
        }
        const passwordHash = await hashPassword(input.password);
        const user = await db.createEmailUser({ name: input.name, email: input.email, passwordHash });
        const sessionToken = await sdk.createSessionToken(user.openId, { name: user.name || '', expiresInMs: ONE_YEAR_MS });
        const cookieOptions = getSessionCookieOptions(ctx.req);
        ctx.res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ONE_YEAR_MS });
        return { success: true };
      }),
    login: publicProcedure
      .input(z.object({
        email: z.string().email("Email inválido"),
        password: z.string().min(1, "Senha é obrigatória"),
      }))
      .mutation(async ({ ctx, input }) => {
        const user = await db.getUserByEmail(input.email);
        if (!user || !user.passwordHash) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Email ou senha inválidos" });
        }
        const valid = await verifyPassword(user.passwordHash, input.password);
        if (!valid) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Email ou senha inválidos" });
        }
        await db.upsertUser({ openId: user.openId, lastSignedIn: new Date() });
        const sessionToken = await sdk.createSessionToken(user.openId, { name: user.name || '', expiresInMs: ONE_YEAR_MS });
        const cookieOptions = getSessionCookieOptions(ctx.req);
        ctx.res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ONE_YEAR_MS });
        return { success: true };
      }),
  }),

  user: router({
    updateWeight: protectedProcedure
      .input(z.object({ weight: z.number().positive() }))
      .mutation(async ({ ctx, input }) => {
        await updateUserWeight(ctx.user.id, input.weight);
        return { success: true };
      }),
  }),

  // Ciclos
  cycles: router({
    getAll: publicProcedure.query(async () => {
      return await db.getAllCycles();
    }),
    getById: publicProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        return await db.getCycleById(input.id);
      }),
  }),

  // Tipos de Treino
  workoutTypes: router({
    getAll: publicProcedure.query(async () => {
      return await db.getAllWorkoutTypes();
    }),
    getByCode: publicProcedure
      .input(z.object({ code: z.string() }))
      .query(async ({ input }) => {
        return await db.getWorkoutTypeByCode(input.code);
      }),
  }),

  // Grupos Musculares
  muscleGroups: router({
    getAll: publicProcedure.query(async () => {
      return await db.getAllMuscleGroups();
    }),
  }),

  // Exercícios
  exercises: router({
    getAll: publicProcedure.query(async () => {
      return await db.getAllExercises();
    }),
    getByMuscleGroup: publicProcedure
      .input(z.object({ muscleGroupId: z.number() }))
      .query(async ({ input }) => {
        return await db.getExercisesByMuscleGroup(input.muscleGroupId);
      }),
  }),

  // Exercícios do Treino
  workoutExercises: router({
    getByCycleAndType: publicProcedure
      .input(z.object({ 
        cycleId: z.number(), 
        workoutTypeId: z.number() 
      }))
      .query(async ({ input }) => {
        return await db.getWorkoutExercises(input.cycleId, input.workoutTypeId);
      }),
  }),

  // Logs de Treino
  workoutLogs: router({
    getMyLogs: protectedProcedure
      .input(z.object({
        limit: z.number().optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        workoutTypeId: z.number().optional(),
      }).optional())
      .query(async ({ ctx, input }) => {
        return await db.getUserWorkoutLogs(ctx.user.id, input?.limit, {
          startDate: input?.startDate,
          endDate: input?.endDate,
          workoutTypeId: input?.workoutTypeId,
        });
      }),
    getVolumeData: protectedProcedure
      .input(z.object({ days: z.number().default(30) }))
      .query(async ({ ctx, input }) => {
        return await db.getWorkoutVolumeByPeriod(ctx.user.id, input.days);
      }),
    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        return await db.getWorkoutLogById(input.id);
      }),
    create: protectedProcedure
      .input(z.object({
        workoutTypeId: z.number(),
        cycleId: z.number(),
        workoutDate: z.string(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        return await db.createWorkoutLog({
          userId: ctx.user.id,
          workoutTypeId: input.workoutTypeId,
          cycleId: input.cycleId,
          workoutDate: input.workoutDate,
          completed: false,
          notes: input.notes,
        });
      }),
    update: protectedProcedure
      .input(z.object({
        id: z.number(),
        completed: z.boolean().optional(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const { id, ...data } = input;
        await db.updateWorkoutLog(id, data);
        return { success: true };
      }),
  }),

  // Logs de Exercício
  exerciseLogs: router({
    getByWorkoutLog: protectedProcedure
      .input(z.object({ workoutLogId: z.number() }))
      .query(async ({ input }) => {
        return await db.getExerciseLogsByWorkoutLog(input.workoutLogId);
      }),
    getLastLog: protectedProcedure
      .input(z.object({ exerciseId: z.number() }))
      .query(async ({ input, ctx }) => {
        return await db.getLastExerciseLog(ctx.user.id, input.exerciseId);
      }),
    getByExercise: protectedProcedure
      .input(z.object({ exerciseId: z.number() }))
      .query(async ({ input, ctx }) => {
        return await db.getExerciseLogsByExercise(ctx.user.id, input.exerciseId);
      }),
    getRecentLogs: protectedProcedure
      .input(z.object({ exerciseId: z.number(), limit: z.number().default(3) }))
      .query(async ({ input, ctx }) => {
        return await db.getRecentExerciseLogs(ctx.user.id, input.exerciseId, input.limit);
      }),
    create: protectedProcedure
      .input(z.object({
        workoutLogId: z.number(),
        exerciseId: z.number(),
        setNumber: z.number(),
        reps: z.number(),
        load: z.string(),
        completed: z.boolean().optional(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        return await db.createExerciseLog(input);
      }),
  }),

  // Logs de Peso
  weightLogs: router({
    getMyLogs: protectedProcedure
      .input(z.object({ limit: z.number().optional() }).optional())
      .query(async ({ ctx, input }) => {
        return await db.getUserWeightLogs(ctx.user.id, input?.limit);
      }),
    create: protectedProcedure
      .input(z.object({
        weight: z.string(),
        logDate: z.string(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        // Atualizar peso atual do usuário
        await db.updateUserWeight(ctx.user.id, parseFloat(input.weight));
        // Criar log de peso
        return await db.createWeightLog({
          userId: ctx.user.id,
          weight: input.weight,
          logDate: input.logDate,
          notes: input.notes,
        });
      }),
  }),

  // Recomendações de Cardio
  cardio: router({
    getRecommendation: publicProcedure
      .input(z.object({ cycleId: z.number() }))
      .query(async ({ input }) => {
        return await db.getCardioRecommendationByCycle(input.cycleId);
      }),
    getMyLogs: protectedProcedure
      .input(z.object({ limit: z.number().optional() }).optional())
      .query(async ({ ctx, input }) => {
        return await db.getUserCardioLogs(ctx.user.id, input?.limit);
      }),
    createLog: protectedProcedure
      .input(z.object({
        cardioDate: z.string(),
        duration: z.number(),
        type: z.string(),
        intensity: z.string().optional(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        return await db.createCardioLog({
          userId: ctx.user.id,
          cardioDate: input.cardioDate,
          duration: input.duration,
          type: input.type,
          intensity: input.intensity,
          notes: input.notes,
        });
      }),
  }),

  // Anamnese
  anamnese: router({
    getMy: protectedProcedure.query(async ({ ctx }) => {
      return await db.getAnamneseByUserId(ctx.user.id);
    }),
    create: protectedProcedure
      .input(z.object({
        age: z.number().optional(),
        height: z.string().optional(),
        currentWeight: z.string().optional(),
        targetWeight: z.string().optional(),
        gender: z.string().optional(),
        primaryGoal: z.string().optional(),
        secondaryGoals: z.string().optional(),
        trainingExperience: z.string().optional(),
        currentTrainingFrequency: z.string().optional(),
        previousInjuries: z.string().optional(),
        medicalRestrictions: z.string().optional(),
        exerciseRestrictions: z.string().optional(),
        availableDays: z.string().optional(),
        sessionDuration: z.string().optional(),
        occupation: z.string().optional(),
        activityLevel: z.string().optional(),
        sleepHours: z.string().optional(),
        stressLevel: z.string().optional(),
        dietType: z.string().optional(),
        supplementation: z.string().optional(),
        chest: z.string().optional(),
        waist: z.string().optional(),
        hips: z.string().optional(),
        thigh: z.string().optional(),
        arm: z.string().optional(),
        bodyFat: z.string().optional(),
        additionalNotes: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        return await db.createAnamnese({
          userId: ctx.user.id,
          ...input,
        });
      }),
    update: protectedProcedure
      .input(z.object({
        age: z.number().optional(),
        height: z.string().optional(),
        currentWeight: z.string().optional(),
        targetWeight: z.string().optional(),
        gender: z.string().optional(),
        primaryGoal: z.string().optional(),
        secondaryGoals: z.string().optional(),
        trainingExperience: z.string().optional(),
        currentTrainingFrequency: z.string().optional(),
        previousInjuries: z.string().optional(),
        medicalRestrictions: z.string().optional(),
        exerciseRestrictions: z.string().optional(),
        availableDays: z.string().optional(),
        sessionDuration: z.string().optional(),
        occupation: z.string().optional(),
        activityLevel: z.string().optional(),
        sleepHours: z.string().optional(),
        stressLevel: z.string().optional(),
        dietType: z.string().optional(),
        supplementation: z.string().optional(),
        chest: z.string().optional(),
        waist: z.string().optional(),
        hips: z.string().optional(),
        thigh: z.string().optional(),
        arm: z.string().optional(),
        bodyFat: z.string().optional(),
        additionalNotes: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        await db.updateAnamnese(ctx.user.id, input);
        return { success: true };
      }),
    generateWorkoutByReference: protectedProcedure
      .input(z.object({
        referenceName: z.string().min(1).max(100),
        goalPeriod: z.string().min(1).max(50).default("6 meses"),
      }))
      .mutation(async ({ ctx, input }) => {
        const anamnese = await db.getAnamneseByUserId(ctx.user.id);
        if (!anamnese) {
          throw new Error("Preencha sua anamnese antes de gerar um treino.");
        }

        const { invokeLLM } = await import("./_core/llm");

        const goalPeriodLabel = input.goalPeriod;
        const availableDays = anamnese.availableDays ?? 4;

        const prompt = `O aluno quer conquistar um físico semelhante ao de **${input.referenceName}** e tem **${goalPeriodLabel}** para chegar ao resultado.

DADOS DO ALUNO:
- Idade: ${anamnese.age} anos
- Gênero: ${anamnese.gender}
- Altura: ${anamnese.height} cm
- Peso atual: ${anamnese.currentWeight} kg
- Peso alvo: ${anamnese.targetWeight} kg
- % Gordura corporal: ${anamnese.bodyFat ?? "não informado"}%
- Medidas: Peito ${anamnese.chest ?? "?"}cm | Cintura ${anamnese.waist ?? "?"}cm | Braço ${anamnese.arm ?? "?"}cm

EXPERIÊNCIA E RESTRIÇÕES:
- Experiência: ${anamnese.trainingExperience}
- Lesões anteriores: ${anamnese.previousInjuries || "Nenhuma"}
- Restrições médicas: ${anamnese.medicalRestrictions || "Nenhuma"}
- Exercícios a evitar: ${anamnese.exerciseRestrictions || "Nenhum"}

DISPONIBILIDADE:
- Dias por semana: ${availableDays}
- Duração da sessão: ${anamnese.sessionDuration}

ESTILO DE VIDA:
- Nível de atividade: ${anamnese.activityLevel}
- Dieta: ${anamnese.dietType}
- Suplementação: ${anamnese.supplementation || "Nenhuma"}

Crie um programa completo com as seguintes seções:

## 🎯 O Físico de ${input.referenceName}
Descreva as características físicas conhecidas de ${input.referenceName} — grupos musculares em destaque, nível de definição, proporções, e o que torna esse físico reconhecível. Seja específico e técnico.

## 📐 Estratégia para Chegar Lá
Levando em conta o prazo de **${goalPeriodLabel}**, explique: qual fase (bulk/cut/recomposição) faz mais sentido agora e por quê; quais grupos musculares priorizar; se vale incluir dias de calistenia para acelerar a definição/funcionalidade.

## 💪 Programa de Treino Inspirado em ${input.referenceName}

O aluno treina ${availableDays} dias por semana. Analise se o físico de ${input.referenceName} exige:
- Treino de 1 único dia fullbody (se ${availableDays} <= 2 dias), OU
- Divisão em ${availableDays} dias por grupo muscular (recomendado para ${availableDays} >= 3 dias)

Se incluir dias de calistenia (ex: pull-ups, dips, paralelas, argolas) em 1-2 dias da semana ajudar a chegar ao físico de ${input.referenceName} mais rápido (ex: físico de ginasta, atleta funcional, luta), inclua-os como dias dedicados.

**OBRIGATÓRIO: use EXATAMENTE este formato para separar cada dia:**

## 🗓️ DIA 1 — [Nome do Grupo/Treino]
[exercícios do dia 1]

## 🗓️ DIA 2 — [Nome do Grupo/Treino]
[exercícios do dia 2]

(continue para todos os ${availableDays} dias)

Se algum dia for de calistenia, indique: **## 🗓️ DIA N — [Nome] (Calistenia)**

Para cada exercício use EXATAMENTE este formato:

### N. Nome do Exercício
**Séries:** X | **Reps:** Y-Z | **Descanso:** Xs
**Execução:** Como executar corretamente.
**Por que está aqui:** Como esse exercício contribui para o físico de ${input.referenceName}.

## 🥗 Nutrição para o Objetivo
Orientações de dieta e macros específicas para alcançar o físico de referência em ${goalPeriodLabel}, considerando o perfil do aluno.

## 📈 Progressão — ${goalPeriodLabel}
Divida em fases cobrindo todo o período de ${goalPeriodLabel}: o que muda em cada fase para aproximar o aluno do objetivo.

Use emojis. Não use tabelas, apenas o formato ### para cada exercício. Responda em português do Brasil.`;

        const response = await invokeLLM({
          messages: [
            { role: "system", content: buildPersonaPrompt(anamnese) },
            { role: "user", content: prompt },
          ],
          maxTokens: 8192,
        });

        const workoutPlan = response.choices[0]?.message?.content || "Erro ao gerar treino";

        return { success: true, workoutPlan, referenceName: input.referenceName, goalPeriod: input.goalPeriod };
      }),
    generateWorkout: protectedProcedure
      .input(z.object({
        anamneseId: z.number().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        // Buscar anamnese do usuário
        const anamnese = await db.getAnamneseByUserId(ctx.user.id);
        if (!anamnese) {
          throw new Error("Anamnese não encontrada. Por favor, preencha sua anamnese primeiro.");
        }

        // Importar função de LLM
        const { invokeLLM } = await import("./_core/llm");

        // Preparar prompt com dados da anamnese
        const prompt = `Você é um personal trainer especializado com anos de experiência. Analise a anamnese abaixo e crie um programa de treino personalizado.

DADOS DO ALUNO:
- Idade: ${anamnese.age} anos
- Gênero: ${anamnese.gender}
- Altura: ${anamnese.height} cm
- Peso Atual: ${anamnese.currentWeight} kg
- Peso Alvo: ${anamnese.targetWeight} kg
- % Gordura: ${anamnese.bodyFat}%

OBJETIVOS:
- Principal: ${anamnese.primaryGoal}
- Secundários: ${anamnese.secondaryGoals}

EXPERIÊNCIA E HISTÓRICO:
- Experiência: ${anamnese.trainingExperience}
- Frequência atual: ${anamnese.currentTrainingFrequency}
- Lesões anteriores: ${anamnese.previousInjuries || "Nenhuma"}

RESTRIÇÕES:
- Médicas: ${anamnese.medicalRestrictions || "Nenhuma"}
- Exercícios a evitar: ${anamnese.exerciseRestrictions || "Nenhum"}

DISPONIBILIDADE:
- Dias disponíveis: ${anamnese.availableDays}
- Duração da sessão: ${anamnese.sessionDuration}

ESTILO DE VIDA:
- Ocupação: ${anamnese.occupation}
- Nível de atividade: ${anamnese.activityLevel}
- Horas de sono: ${anamnese.sleepHours}
- Nível de estresse: ${anamnese.stressLevel}

NUTRIÇÃO:
- Tipo de dieta: ${anamnese.dietType}
- Suplementação: ${anamnese.supplementation}

OBSERVAÇÕES:
${anamnese.additionalNotes || "Nenhuma"}

Crie um programa de treino completo e personalizado. IMPORTANTE: para cada exercício, use EXATAMENTE este formato:

### N. Nome do Exercício
**Séries:** X | **Reps:** Y-Z | **Descanso:** Xs
**Execução:** Descrição detalhada de como executar o exercício corretamente, incluindo posicionamento, movimento, pegada e respiração.
**Dica:** Observação técnica importante ou técnica avançada quando aplicável.

Estrutura do programa:
1. Título do programa com # (ex: # Programa de Musculação Personalizado)
2. Divisão em 4 sessões (A, B, C, D) com ## para cada sessão
3. Para cada sessão: grupos musculares trabalhados e 8-12 exercícios no formato acima
4. Seção "## Cardio" com recomendações
5. Seção "## Progressão de Carga" com orientações

Não use tabelas, apenas o formato de cabeçalho ### para cada exercício. Formate em Markdown com seções claras.`;

        // Chamar LLM com persona personalizada
        const response = await invokeLLM({
          messages: [
            { role: "system", content: buildPersonaPrompt(anamnese) },
            { role: "user", content: prompt },
          ],
        });

        const workoutPlan = response.choices[0]?.message?.content || "Erro ao gerar treino";

        return {
          success: true,
          workoutPlan,
          anamnese,
        };
      }),
  }),

  // Treinos IA Salvos
  savedWorkouts: router({
    save: protectedProcedure
      .input(z.object({
        type: z.enum(["calistenia", "copied", "musculacao"]),
        title: z.string().min(1),
        content: z.string().min(1),
        athleteName: z.string().optional(),
        videoUrl: z.string().optional(),
        videoAnalysis: z.string().optional(),
        focus: z.string().optional(),
        duration: z.number().optional(),
        difficulty: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        // Apagar treinos anteriores do mesmo tipo para não acumular lixo
        const existing = await db.getSavedAiWorkouts(ctx.user.id, input.type);
        for (const w of existing) {
          await db.deleteSavedAiWorkout(w.id, ctx.user.id);
        }
        const saved = await db.saveAiWorkout({ userId: ctx.user.id, ...input });
        return { success: true, id: saved.id };
      }),
    getAll: protectedProcedure
      .input(z.object({ type: z.enum(["calistenia", "copied", "musculacao"]).optional() }))
      .query(async ({ ctx, input }) => {
        return await db.getSavedAiWorkouts(ctx.user.id, input.type);
      }),
    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ ctx, input }) => {
        return await db.getSavedAiWorkoutById(input.id, ctx.user.id);
      }),
    savePersonagemDays: protectedProcedure
      .input(z.object({
        referenceName: z.string().min(1).max(100),
        goalPeriod: z.string(),
        days: z.array(z.object({
          title: z.string().min(1),
          content: z.string().min(1),
          focus: z.string().optional(),
        })),
      }))
      .mutation(async ({ ctx, input }) => {
        // Delete previously saved days for this reference (both musculacao and calistenia)
        const [existingMusc, existingCal] = await Promise.all([
          db.getSavedAiWorkouts(ctx.user.id, "musculacao"),
          db.getSavedAiWorkouts(ctx.user.id, "calistenia"),
        ]);
        const toDelete = [
          ...existingMusc.filter(w => w.athleteName === input.referenceName),
          ...existingCal.filter(w => w.athleteName === input.referenceName),
        ];
        for (const w of toDelete) {
          await db.deleteSavedAiWorkout(w.id, ctx.user.id);
        }
        const saved = [];
        for (const day of input.days) {
          const result = await db.saveAiWorkout({
            userId: ctx.user.id,
            type: day.focus === "calistenia" ? "calistenia" : "musculacao",
            title: day.title,
            content: day.content,
            athleteName: input.referenceName,
            focus: day.focus,
          });
          saved.push(result);
        }
        return { success: true, ids: saved.map(s => s.id), count: saved.length };
      }),
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        await db.deleteSavedAiWorkout(input.id, ctx.user.id);
        return { success: true };
      }),
  }),

  // Calistenia — treinos em casa gerados por IA
  calistenia: router({
    generate: protectedProcedure
      .input(z.object({
        focus: z.string().optional(),
        duration: z.number().optional(),
        difficulty: z.enum(["iniciante", "intermediario", "avancado"]).optional(),
        equipment: z.enum(["nenhum", "barra", "elastico", "completo"]).optional(),
        mode: z.enum(["padrao", "circuito", "amrap", "emom"]).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const anamnese = await db.getAnamneseByUserId(ctx.user.id);
        if (!anamnese) {
          throw new Error("Preencha sua anamnese antes de gerar um treino de calistenia.");
        }

        const { invokeLLM } = await import("./_core/llm");

        const focusText = input.focus ? `Foco do treino: ${input.focus}` : "Treino full body";
        const durationText = input.duration ? `${input.duration} minutos` : anamnese.sessionDuration || "60 minutos";
        const difficultyText = input.difficulty || (anamnese.trainingExperience?.toLowerCase().includes("iniciante") ? "iniciante" : "intermediario");

        const equipmentDescriptions: Record<string, string> = {
          nenhum: "Sem nenhum equipamento — use apenas o peso do corpo (flexões, agachamentos, prancha, burpees, mountain climbers, afundos, etc.)",
          barra: "Barra de porta disponível — inclua exercícios de tração (pull-up, chin-up, Australian row) além dos exercícios de peso corporal",
          elastico: "Elásticos de resistência disponíveis — use para adicionar resistência a agachamentos, remadas, extensões e exercícios de ombro",
          completo: "Barra de porta + elásticos disponíveis — máxima variedade: inclua trações, exercícios com elástico e peso corporal",
        };
        const equipmentText = equipmentDescriptions[input.equipment ?? "nenhum"];

        const mode = input.mode ?? "padrao";

        const modeInstructions: Record<string, string> = {
          padrao: `Estrutura do treino:
1. Título com # (ex: # Treino de Calistenia Full Body)
2. Aquecimento (5-10 min): 3-4 exercícios
3. Bloco principal (${durationText}): 6-10 exercícios
4. Desaquecimento (5 min): 2-3 exercícios
5. Dicas de progressão

Para cada exercício: **Séries:** X | **Reps:** Y-Z | **Descanso:** Xs`,

          circuito: `Este é um treino em FORMATO DE CIRCUITO. O aluno fará todos os exercícios em sequência sem pausas longas entre eles, descansará entre as rodadas e repetirá o circuito completo.

Estrutura:
1. Título com # incluindo "— Circuito X Rodadas" (ex: # Treino Circuito Full Body — 3 Rodadas)
2. Aquecimento (5 min): 3 exercícios
3. Circuito principal: 6-8 exercícios
4. Desaquecimento (5 min): 2 exercícios

Para cada exercício no circuito principal: **Séries:** [NÚMERO DE RODADAS] | **Reps:** Y-Z | **Descanso:** 0s
(Descanso 0s entre exercícios; o descanso real de 60-90s é apenas ENTRE RODADAS)
Inclua após o título do circuito principal uma linha: **Descanso entre rodadas:** 90s`,

          amrap: `Este é um treino AMRAP (As Many Rounds As Possible). O aluno tem um tempo fixo e deve completar o máximo de rodadas do circuito.

Estrutura:
1. Título com # incluindo "AMRAP ${durationText}" (ex: # AMRAP ${durationText} — Full Body)
2. Aquecimento (5 min): 3 exercícios com séries/reps normais
3. Bloco AMRAP: 5-7 exercícios com reps moderadas (10-15 por exercício — deve dar pra completar cada exercício em 30-45s)
4. Desaquecimento (5 min): 2 exercícios

Para cada exercício no bloco AMRAP: **Séries:** 1 | **Reps:** Y | **Descanso:** 0s
Inclua após o título do bloco AMRAP: **Tempo total:** ${input.duration || 20} min`,

          emom: `Este é um treino EMOM (Every Minute On the Minute). A cada minuto o aluno executa os reps especificados e descansa o restante do minuto.

Estrutura:
1. Título com # incluindo "EMOM ${durationText}" (ex: # EMOM ${durationText} — Core e Cardio)
2. Aquecimento (5 min): 3 exercícios normais
3. Bloco EMOM: 6-10 exercícios (um por minuto, rotacionando)
4. Desaquecimento (3 min)

Para cada exercício no EMOM: **Séries:** 1 | **Reps:** Y | **Descanso:** 60s
Os reps devem ser completáveis em 25-35 segundos (o resto é descanso no minuto).
O bloco EMOM tem ${input.duration || 20} minutos — alterne os exercícios em loop.`,
        };

        const baseHeader = `Você é um especialista em calistenia e treino funcional. Crie um treino de calistenia para ser feito EM CASA.

DADOS DO ALUNO:
- Idade: ${anamnese.age} anos
- Gênero: ${anamnese.gender}
- Peso: ${anamnese.currentWeight} kg
- Objetivo principal: ${anamnese.primaryGoal}
- Experiência: ${anamnese.trainingExperience}
- Lesões/restrições: ${anamnese.previousInjuries || "Nenhuma"}
- Restrições médicas: ${anamnese.medicalRestrictions || "Nenhuma"}
- Exercícios a evitar: ${anamnese.exerciseRestrictions || "Nenhum"}

PARÂMETROS:
- ${focusText}
- Duração: ${durationText}
- Nível: ${difficultyText}
- Equipamentos: ${equipmentText}

IMPORTANTE: use EXATAMENTE este formato para cada exercício:

### N. Nome do Exercício
**Séries:** X | **Reps:** Y-Z | **Descanso:** Xs
**Execução:** Como executar corretamente.
**Dica:** Variação ou ponto de atenção.

${modeInstructions[mode]}

Use emojis. Não use tabelas, apenas o formato ### para cada exercício.`;

        const prompt = baseHeader;

        const response = await invokeLLM({
          messages: [
            { role: "system", content: buildPersonaPrompt(anamnese) },
            { role: "user", content: prompt },
          ],
        });

        const rawContent = response.choices[0]?.message?.content || "Erro ao gerar treino";
        // Prefixo de modo embutido no conteúdo para que o executor possa detectar o modo
        const modePrefix = mode !== "padrao" ? `[MODE:${mode}]\n` : "";

        return {
          success: true,
          workoutPlan: modePrefix + rawContent,
          params: { focus: input.focus, duration: input.duration, difficulty: difficultyText, mode },
        };
      }),
  }),

  // Copiar Treino — analisa vídeo de rotina de atleta e adapta à anamnese
  copiarTreino: router({
    fromVideo: protectedProcedure
      .input(z.object({
        videoUrl: z.string().url(),
        athleteName: z.string().optional(),
        additionalContext: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const anamnese = await db.getAnamneseByUserId(ctx.user.id);
        if (!anamnese) {
          throw new Error("Preencha sua anamnese antes de copiar um treino.");
        }

        const { invokeLLM } = await import("./_core/llm");

        // Primeiro: analisar o vídeo para extrair a rotina de treino
        const videoAnalysisResponse = await invokeLLM({
          messages: [
            {
              role: "system",
              content: "Você é um especialista em análise de treinos de atletas e fisiculturistas. Sua tarefa é extrair informações detalhadas sobre rotinas de treino a partir de vídeos."
            },
            {
              role: "user",
              content: [
                {
                  type: "text" as const,
                  text: `Analise este vídeo de treino${input.athleteName ? ` do(a) ${input.athleteName}` : ""} e extraia:
1. Todos os exercícios realizados (nome, séries, repetições, carga se visível)
2. Grupos musculares trabalhados
3. Ordem dos exercícios
4. Técnicas especiais utilizadas (drop set, super set, etc)
5. Tempo de descanso estimado
6. Intensidade geral do treino
7. Qualquer dica ou observação relevante mencionada

Contexto adicional: ${input.additionalContext || "Nenhum"}

Formate a análise de forma estruturada e detalhada.`
                },
                {
                  type: "file_url" as const,
                  file_url: {
                    url: input.videoUrl,
                    mime_type: "video/mp4" as const
                  }
                }
              ]
            }
          ],
        });

        const videoAnalysis = videoAnalysisResponse.choices[0]?.message?.content || "";

        // Segundo: adaptar o treino extraído à anamnese do usuário
        const adaptationPrompt = `Você é um personal trainer experiente. Analise a rotina de treino extraída de um vídeo e adapte-a para o aluno abaixo, respeitando suas limitações e objetivos.

ROTINA ORIGINAL EXTRAÍDA DO VÍDEO:
${videoAnalysis}

DADOS DO ALUNO:
- Idade: ${anamnese.age} anos
- Gênero: ${anamnese.gender}
- Peso: ${anamnese.currentWeight} kg
- Objetivo principal: ${anamnese.primaryGoal}
- Experiência: ${anamnese.trainingExperience}
- Lesões/restrições: ${anamnese.previousInjuries || "Nenhuma"}
- Restrições médicas: ${anamnese.medicalRestrictions || "Nenhuma"}
- Exercícios a evitar: ${anamnese.exerciseRestrictions || "Nenhum"}
- Duração disponível: ${anamnese.sessionDuration || "60 minutos"}
- Nível de atividade: ${anamnese.activityLevel}

Crie uma versão adaptada da rotina. IMPORTANTE: para cada exercício do treino adaptado, use EXATAMENTE este formato:

### N. Nome do Exercício
**Séries:** X | **Reps:** Y-Z | **Descanso:** Xs
**Execução:** Descrição detalhada de como executar o exercício corretamente, incluindo posicionamento, movimento e respiração.
**Dica:** Observação ou modificação feita em relação ao original.

Estrutura da resposta:
1. Título do treino com # (ex: # Treino Adaptado - [Nome do Atleta])
2. Seção "## Análise do Treino Original" (resumo breve)
3. Seção "## Treino Adaptado" com todos os exercícios no formato acima
4. Seção "## Modificações" (o que mudou e por quê)
5. Seção "## Progressão Sugerida" (como evoluir nas próximas 4 semanas)

Não use tabelas, apenas o formato de cabeçalho ### para cada exercício. Use emojis para tornar mais visual.`;

        const adaptationResponse = await invokeLLM({
          messages: [
            { role: "system", content: buildPersonaPrompt(anamnese) },
            { role: "user", content: adaptationPrompt },
          ],
        });

        return {
          success: true,
          videoAnalysis,
          adaptedWorkout: adaptationResponse.choices[0]?.message?.content || "Erro ao adaptar treino",
          athleteName: input.athleteName,
          videoUrl: input.videoUrl,
        };
      }),
  }),

  // Achievements
  achievements: router({
    getAll: publicProcedure.query(async () => {
      return await db.getAllAchievements();
    }),
    getMy: protectedProcedure.query(async ({ ctx }) => {
      return await db.getUserAchievements(ctx.user.id);
    }),
    unlock: protectedProcedure
      .input(z.object({ achievementId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        return await db.unlockAchievement(ctx.user.id, input.achievementId);
      }),
  }),

   // Profile
  profile: router({
    updateWeight: protectedProcedure
      .input(z.object({ weight: z.number().positive() }))
      .mutation(async ({ ctx, input }) => {
        await db.updateUserWeight(ctx.user.id, input.weight);
        return { success: true };
      }),
  }),
  // Dietas IA
  diets: router({
    generate: protectedProcedure
      .input(z.object({
        objective: z.enum(["bulking", "cutting", "manutencao", "recomposicao"]),
        weight: z.string(),
        height: z.string(),
        age: z.number(),
        gender: z.string(),
        activityLevel: z.string(),
        restrictions: z.string().optional(),
        preferences: z.string().optional(),
        mealsPerDay: z.number().min(3).max(7).default(5),
      }))
      .mutation(async ({ ctx, input }) => {
        const objectiveLabels: Record<string, string> = {
          bulking: "Ganho de Massa Muscular (Bulking)",
          cutting: "Perda de Gordura (Cutting)",
          manutencao: "Manutenção do Peso",
          recomposicao: "Recomposição Corporal",
        };
        const activityLabels: Record<string, string> = {
          sedentario: "Sedentário (sem exercício)",
          leve: "Levemente ativo (1-2x/semana)",
          moderado: "Moderadamente ativo (3-4x/semana)",
          ativo: "Muito ativo (5-6x/semana)",
          muito_ativo: "Extremamente ativo (2x/dia)",
        };
        const prompt = `Crie um plano alimentar completo e detalhado para:

**Dados do usuário:**
- Objetivo: ${objectiveLabels[input.objective] || input.objective}
- Peso: ${input.weight}kg
- Altura: ${input.height}cm
- Idade: ${input.age} anos
- Gênero: ${input.gender}
- Nível de atividade: ${activityLabels[input.activityLevel] || input.activityLevel}
- Restrições alimentares: ${input.restrictions || "Nenhuma"}
- Preferências: ${input.preferences || "Nenhuma"}
- Refeições por dia: ${input.mealsPerDay}

IMPORTANTE: Use EXATAMENTE este formato para cada refeição:

## Refeição N: [Nome da Refeição] ([Horário sugerido])
**Macros:** Proteína: Xg | Carboidratos: Xg | Gordura: Xg | Calorias: X kcal

### Alimentos:
- [Alimento]: [quantidade] - [preparo/observação]
- [Alimento]: [quantidade]

**Dica:** Observação importante sobre esta refeição.

Estrutura completa da resposta:
1. Título com # (ex: # Plano Alimentar - [Objetivo])
2. Seção "## Resumo Nutricional" com total de calorias, proteína, carboidratos e gordura diários
3. Seção "## Distribuição das Refeições" com cada refeição no formato acima
4. Seção "## Orientações Gerais" com dicas de hidratação, suplementação e comportamento alimentar
5. Seção "## Substituições" com opções para trocar alimentos principais

Use emojis para tornar mais visual. Seja prático e objetivo.`;
        const anamnese = await db.getAnamneseByUserId(ctx.user.id).catch(() => null);
        const response = await invokeLLM({
          messages: [
            { role: "system", content: buildPersonaPrompt(anamnese) },
            { role: "user", content: prompt },
          ],
        });
        const rawContent = response.choices[0]?.message?.content;
        const content = typeof rawContent === "string" ? rawContent : "";
        // Extrair macros totais do conteúdo
        const caloriesMatch = content.match(/Total.*?(\d{3,4})\s*kcal/i) || content.match(/(\d{3,4})\s*kcal.*?total/i);
        const proteinMatch = content.match(/Prote[ií]na.*?(\d{2,3})g/i);
        const carbsMatch = content.match(/Carboidratos.*?(\d{2,3})g/i);
        const fatMatch = content.match(/Gordura.*?(\d{2,3})g/i);
        const title = `Dieta ${objectiveLabels[input.objective]} - ${new Date().toLocaleDateString("pt-BR")}`;
        const saved = await db.saveDiet({
          userId: ctx.user.id,
          title,
          objective: input.objective,
          content,
          weight: input.weight,
          height: input.height,
          age: input.age,
          gender: input.gender,
          activityLevel: input.activityLevel,
          restrictions: input.restrictions,
          preferences: input.preferences,
          targetCalories: caloriesMatch ? parseInt(caloriesMatch[1]) : null,
          targetProtein: proteinMatch ? parseInt(proteinMatch[1]) : null,
          targetCarbs: carbsMatch ? parseInt(carbsMatch[1]) : null,
          targetFat: fatMatch ? parseInt(fatMatch[1]) : null,
        });
        return { success: true, content, insertId: (saved as any).insertId };
      }),
    getAll: protectedProcedure.query(async ({ ctx }) => {
      return await db.getDietsByUser(ctx.user.id);
    }),
    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ ctx, input }) => {
        const diet = await db.getDietById(input.id);
        if (!diet || diet.userId !== ctx.user.id) return null;
        return diet;
      }),
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        await db.deleteDiet(input.id, ctx.user.id);
        return { success: true };
      }),
    getLatest: protectedProcedure.query(async ({ ctx }) => {
      return await db.getLatestDiet(ctx.user.id);
    }),
  }),

  // ─── Contador de Calorias ─────────────────────────────────────────────────
  foodLogs: router({
    getByDate: protectedProcedure
      .input(z.object({ date: z.string() })) // YYYY-MM-DD
      .query(async ({ ctx, input }) => {
        return await db.getFoodLogsByDate(ctx.user.id, input.date);
      }),
    add: protectedProcedure
      .input(z.object({
        date: z.string(),
        meal: z.enum(["cafe_manha", "lanche_manha", "almoco", "lanche_tarde", "jantar", "ceia"]),
        name: z.string().min(1),
        calories: z.number().min(0),
        protein: z.number().min(0),
        carbs: z.number().min(0),
        fat: z.number().min(0),
        quantity: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        await db.addFoodLog({ userId: ctx.user.id, ...input });
        return { success: true };
      }),
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        await db.deleteFoodLog(input.id, ctx.user.id);
        return { success: true };
      }),
  }),
  // ─── Chat com Personal/Nutricionista ────────────────────────────────────────
  chat: router({
    sendMessage: protectedProcedure
      .input(z.object({
        messages: z.array(z.object({
          role: z.enum(["user", "assistant"]),
          content: z.string(),
        })),
      }))
      .mutation(async ({ ctx, input }) => {
        const anamnese = await db.getAnamneseByUserId(ctx.user.id).catch(() => null);

        const response = await invokeLLM({
          messages: [
            { role: "system", content: buildPersonaPrompt(anamnese) },
            ...input.messages,
          ],
          maxTokens: 2048,
        });

        const reply = response.choices[0]?.message?.content || "Desculpe, não consegui gerar uma resposta.";
        return { reply };
      }),
  }),
});
export type AppRouter = typeof appRouter;
