import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { trpc } from "@/lib/trpc";
import { Clapperboard, Loader2, BookmarkPlus, Bookmark, RefreshCw, Search, Calendar, Layers } from "lucide-react";
import { useState } from "react";
import { Streamdown } from "streamdown";
import { toast } from "sonner";

type GoalPeriodPreset = "3_meses" | "6_meses" | "1_ano" | "outros";

const GOAL_PERIODS: { value: GoalPeriodPreset; label: string; description: string }[] = [
  { value: "3_meses", label: "3 meses", description: "Transformação rápida" },
  { value: "6_meses", label: "6 meses", description: "Resultado sólido" },
  { value: "1_ano", label: "1 ano", description: "Transformação completa" },
  { value: "outros", label: "Outros", description: "Definir prazo" },
];

const PRESETS = [
  { label: "Thor", emoji: "⚡", category: "Personagem" },
  { label: "Henry Cavill", emoji: "🦸", category: "Ator" },
  { label: "Cristiano Ronaldo", emoji: "⚽", category: "Atleta" },
  { label: "Arnold Schwarzenegger", emoji: "🏆", category: "Atleta" },
  { label: "Chris Hemsworth", emoji: "🎬", category: "Ator" },
  { label: "Zac Efron", emoji: "🌊", category: "Ator" },
  { label: "Conor McGregor", emoji: "🥊", category: "Atleta" },
  { label: "John Wick", emoji: "🔫", category: "Personagem" },
  { label: "Ryan Reynolds", emoji: "😎", category: "Ator" },
  { label: "Neymar Jr", emoji: "⚽", category: "Atleta" },
  { label: "Frank Zane", emoji: "🎖️", category: "Atleta" },
  { label: "Jeff Cavaliere", emoji: "💪", category: "Atleta" },
];

interface ParsedDay {
  title: string;
  content: string;
  isCalistenia: boolean;
  dayNumber: number;
}

function parseDays(plan: string): ParsedDay[] {
  // ️? makes the variation selector optional — LLMs sometimes omit it
  const dayHeaderRegex = /## 🗓️?\s*DIA\s*(\d+)[^\n]*/g;
  const matches = Array.from(plan.matchAll(dayHeaderRegex));

  if (matches.length === 0) return [];

  return matches.map((match, idx) => {
    const headerEnd = match.index! + match[0].length;
    const nextMatch = matches[idx + 1];

    let end: number;
    if (nextMatch) {
      end = nextMatch.index!;
    } else {
      // Último dia: cortar na próxima seção ## que vier depois do header
      // (seja nutrição, progressão, ou qualquer outra) — independente da ordem
      const nextSectionIdx = plan.indexOf('\n## ', headerEnd);
      end = nextSectionIdx > -1 ? nextSectionIdx : plan.length;
    }

    const title = match[0].replace(/## 🗓️?\s*/, "").trim();
    const content = plan.slice(headerEnd, end).trim();
    const isCalistenia = title.toLowerCase().includes("calistenia");

    return { title, content, isCalistenia, dayNumber: parseInt(match[1], 10) };
  });
}

export default function TreinoPersonagem() {
  const [input, setInput] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [goalPreset, setGoalPreset] = useState<GoalPeriodPreset>("6_meses");
  const [customGoal, setCustomGoal] = useState("");
  const [generatedPlan, setGeneratedPlan] = useState<string | null>(null);
  const [referenceName, setReferenceName] = useState<string | null>(null);
  const [parsedDays, setParsedDays] = useState<ParsedDay[]>([]);
  const [saved, setSaved] = useState(false);

  const generateMutation = trpc.anamnese.generateWorkoutByReference.useMutation({
    onSuccess: (data) => {
      const plan = String(data.workoutPlan);
      setGeneratedPlan(plan);
      setReferenceName(data.referenceName);
      setSaved(false);
      const days = parseDays(plan);
      setParsedDays(days);
      toast.success("Treino gerado com sucesso!");
    },
    onError: (error) => {
      toast.error(`Erro ao gerar treino: ${error.message}`);
    },
  });

  const savePersonagemDaysMutation = trpc.savedWorkouts.savePersonagemDays.useMutation({
    onSuccess: (data) => {
      setSaved(true);
      toast.success(
        data.count > 1
          ? `${data.count} dias salvos em Treinos Salvos!`
          : "Treino salvo em Treinos Salvos!"
      );
    },
    onError: (err) => toast.error(err.message),
  });

  const resolvedGoalPeriod = goalPreset === "outros"
    ? customGoal.trim() || "período personalizado"
    : GOAL_PERIODS.find(g => g.value === goalPreset)?.label ?? "6 meses";

  const handleGenerate = (name?: string) => {
    const target = name ?? input.trim();
    if (!target) {
      toast.error("Digite ou escolha uma referência.");
      return;
    }
    if (goalPreset === "outros" && !customGoal.trim()) {
      toast.error("Digite o prazo desejado.");
      return;
    }
    setGeneratedPlan(null);
    setSaved(false);
    setParsedDays([]);
    generateMutation.mutate({ referenceName: target, goalPeriod: resolvedGoalPeriod });
  };

  const handleSelectPreset = (label: string) => {
    setSelected(label);
    setInput(label);
  };

  const handleSave = () => {
    if (!generatedPlan || !referenceName) return;

    const dateStr = new Date().toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
    const goalLabel = resolvedGoalPeriod;

    if (parsedDays.length > 0) {
      const validDays = parsedDays.filter(d => d.content.length > 0);
      if (validDays.length === 0) {
        toast.error("Nenhum dia com conteúdo detectado. Tente gerar novamente.");
        return;
      }
      savePersonagemDaysMutation.mutate({
        referenceName,
        goalPeriod: resolvedGoalPeriod,
        days: validDays.map((day) => ({
          title: `${day.title} — ${referenceName} (${dateStr})`,
          content: day.content,
          focus: day.isCalistenia ? "calistenia" : "musculacao",
        })),
      });
    } else {
      // Fallback: save as single entry
      savePersonagemDaysMutation.mutate({
        referenceName,
        goalPeriod: resolvedGoalPeriod,
        days: [{
          title: `Treino Inspirado: ${referenceName} ${goalLabel} (${dateStr})`,
          content: generatedPlan,
          focus: "musculacao",
        }],
      });
    }
  };

  const handleReset = () => {
    setGeneratedPlan(null);
    setReferenceName(null);
    setSaved(false);
    setParsedDays([]);
    setInput(selected ?? "");
  };

  const isSaving = savePersonagemDaysMutation.isPending;

  return (
    <div className="min-h-screen bg-background">
      <main className="container py-8">
        {/* Header */}
        <div className="flex items-center gap-3 mb-8">
          <div className="p-2 bg-primary/10 rounded-lg">
            <Clapperboard className="w-6 h-6 text-primary" />
          </div>
          <div>
            <h1 className="text-2xl font-bold">Treino Inspirado em...</h1>
            <p className="text-sm text-muted-foreground">
              Escolha um personagem, ator ou atleta e receba um programa focado em conquistar aquele físico
            </p>
          </div>
        </div>

        {/* Configuração */}
        {!generatedPlan && !generateMutation.isPending && (
          <div className="space-y-6">
            {/* Goal period */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-primary" />
                  Qual é o seu prazo?
                </CardTitle>
                <CardDescription>O programa será adaptado para maximizar resultados nesse período</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex gap-2 flex-wrap">
                  {GOAL_PERIODS.map((opt) => (
                    <button
                      key={opt.value}
                      onClick={() => setGoalPreset(opt.value)}
                      className={`flex flex-col items-center px-5 py-2.5 rounded-lg text-sm border transition-colors ${
                        goalPreset === opt.value
                          ? "bg-primary text-primary-foreground border-primary"
                          : "bg-card border-border hover:border-primary/50 hover:bg-primary/5"
                      }`}
                    >
                      <span className="font-semibold">{opt.label}</span>
                      <span className={`text-xs mt-0.5 ${goalPreset === opt.value ? "opacity-80" : "text-muted-foreground"}`}>
                        {opt.description}
                      </span>
                    </button>
                  ))}
                </div>
                {goalPreset === "outros" && (
                  <div className="mt-3 flex gap-2 items-center">
                    <Input
                      placeholder="Ex: 2 meses, 8 semanas, 45 dias..."
                      className="max-w-xs"
                      value={customGoal}
                      onChange={(e) => setCustomGoal(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && input.trim() && handleGenerate()}
                      autoFocus
                    />
                    {customGoal.trim() && (
                      <span className="text-sm text-muted-foreground">→ programa de {customGoal.trim()}</span>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Input livre */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Quem é sua referência?</CardTitle>
                <CardDescription>Digite qualquer personagem, ator, atleta ou pessoa famosa</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <Input
                      placeholder="Ex: Wolverine, Lebron James, Hulk Hogan..."
                      className="pl-9"
                      value={input}
                      onChange={(e) => { setInput(e.target.value); setSelected(null); }}
                      onKeyDown={(e) => e.key === "Enter" && handleGenerate()}
                    />
                  </div>
                  <Button onClick={() => handleGenerate()} disabled={!input.trim()}>
                    Gerar
                  </Button>
                </div>
              </CardContent>
            </Card>

            {/* Chips de sugestão */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Sugestões populares</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="flex flex-wrap gap-2">
                  {PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      onClick={() => handleSelectPreset(preset.label)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm border transition-colors ${
                        selected === preset.label
                          ? "bg-primary text-primary-foreground border-primary"
                          : "bg-card border-border hover:border-primary/50 hover:bg-primary/5"
                      }`}
                    >
                      <span>{preset.emoji}</span>
                      <span>{preset.label}</span>
                      <span className="text-xs opacity-60">· {preset.category}</span>
                    </button>
                  ))}
                </div>
                {selected && (
                  <Button
                    className="mt-4 w-full"
                    size="lg"
                    onClick={() => handleGenerate(selected)}
                  >
                    <Clapperboard className="w-5 h-5 mr-2" />
                    Gerar Treino Inspirado em {selected}
                  </Button>
                )}
              </CardContent>
            </Card>
          </div>
        )}

        {/* Loading */}
        {generateMutation.isPending && (
          <Card>
            <CardContent className="py-12 text-center">
              <Clapperboard className="w-12 h-12 mx-auto mb-4 text-primary animate-pulse" />
              <h3 className="text-lg font-semibold mb-2">Montando seu treino...</h3>
              <p className="text-muted-foreground">
                Analisando o físico de referência e adaptando à sua anamnese. Pode levar alguns segundos.
              </p>
            </CardContent>
          </Card>
        )}

        {/* Resultado */}
        {generatedPlan && (
          <div className="space-y-6">
            <Card className="border-primary/30 bg-gradient-to-br from-card to-primary/5">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Clapperboard className="w-5 h-5 text-primary" />
                  Treino Inspirado em {referenceName}
                </CardTitle>
                <CardDescription className="flex items-center gap-2">
                  <Calendar className="w-3.5 h-3.5" />
                  Programa de {resolvedGoalPeriod}
                  {parsedDays.filter(d => d.content.length > 0).length > 1 && (
                    <>
                      <span className="text-muted-foreground">·</span>
                      <Layers className="w-3.5 h-3.5" />
                      {parsedDays.filter(d => d.content.length > 0).length} dias detectados
                      {parsedDays.some(d => d.isCalistenia) && " (inclui calistenia)"}
                    </>
                  )}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex gap-3 flex-wrap">
                  <Button onClick={handleReset} variant="outline" disabled={generateMutation.isPending}>
                    <RefreshCw className="w-4 h-4 mr-2" />
                    Nova Referência
                  </Button>
                  <Button
                    onClick={handleSave}
                    disabled={isSaving || saved}
                    variant={saved ? "secondary" : "default"}
                  >
                    {saved ? (
                      <><Bookmark className="w-4 h-4 mr-2 fill-current" />Salvo</>
                    ) : isSaving ? (
                      <><Loader2 className="w-4 h-4 mr-2 animate-spin" />Salvando...</>
                    ) : parsedDays.filter(d => d.content.length > 0).length > 1 ? (
                      <><BookmarkPlus className="w-4 h-4 mr-2" />Salvar {parsedDays.filter(d => d.content.length > 0).length} dias</>
                    ) : (
                      <><BookmarkPlus className="w-4 h-4 mr-2" />Salvar Treino</>
                    )}
                  </Button>
                </div>
                {parsedDays.filter(d => d.content.length > 0).length > 1 && !saved && (
                  <p className="text-xs text-muted-foreground mt-3">
                    Cada dia será salvo separadamente em Treinos Salvos
                    {parsedDays.filter(d => d.isCalistenia && d.content.length > 0).length > 0 &&
                      ` (${parsedDays.filter(d => d.isCalistenia && d.content.length > 0).length} dia(s) de calistenia incluídos)`
                    }
                  </p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="pt-6">
                <div className="prose prose-invert max-w-none">
                  <Streamdown>{generatedPlan}</Streamdown>
                </div>
              </CardContent>
            </Card>
          </div>
        )}
      </main>
    </div>
  );
}
