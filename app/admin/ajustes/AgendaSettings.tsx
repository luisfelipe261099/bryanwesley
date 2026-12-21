"use client";

import { useState, useTransition } from "react";
import { CalendarOff, Clock, Loader2, Plus, Power, Store, X } from "lucide-react";
import type { Settings } from "@/db/schema";
import { saveSettings, addBlock, removeBlock, saveShopInfo } from "../actions";
import {
  Card,
  notify,
  Feedback,
  SelectInput,
  TextInput,
  Toggle,
  type Msg,
} from "@/components/admin/Feedback";
import { minutesToHHMM } from "@/lib/time";

const WEEKDAYS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
const ADVANCE = [0, 1, 2, 4, 12, 24, 48];

function hhmmToMinutes(v: string) {
  const [h, m] = v.split(":").map(Number);
  return h * 60 + m;
}

export function AgendaSettings({ settings }: { settings: Settings }) {
  const [form, setForm] = useState(settings);
  const [msg, setMsg] = useState<Msg>(null);
  const [pending, start] = useTransition();

  function patch(p: Partial<Settings>) {
    setForm((f) => ({ ...f, ...p }));
  }

  function save() {
    setMsg(null);
    start(async () => {
      const res = await saveSettings({
        acceptingBookings: form.acceptingBookings,
        minAdvanceHours: form.minAdvanceHours,
        slotMinutes: form.slotMinutes,
        openMinute: form.openMinute,
        closeMinute: form.closeMinute,
        closedWeekdays: form.closedWeekdays,
        maxAdvanceDays: form.maxAdvanceDays,
        defaultBarberPct: form.defaultBarberPct,
        memberNightFrom: form.memberNightFrom,
        autoCharge: form.autoCharge,
        subscriptionCommissionBase: form.subscriptionCommissionBase === "PRECO_TABELA" ? "PRECO_TABELA" : "RATEIO",
        memberExtraDiscountPct: form.memberExtraDiscountPct,
      });
      setMsg(notify(res, "Salvo."));
    });
  }

  return (
    <Card
      title="Regras da agenda"
      desc="Vale na hora para todos os clientes."
      icon={<CalendarOff className="h-5 w-5" />}
    >
      <div className="space-y-5">
        <Toggle
          checked={form.acceptingBookings}
          onChange={(v) => patch({ acceptingBookings: v })}
          label="Aceitar novos agendamentos"
          hint={form.acceptingBookings ? "Agenda aberta" : "Agenda pausada"}
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <TextInput
            label="Abertura"
            type="time"
            value={minutesToHHMM(form.openMinute)}
            onChange={(e) => patch({ openMinute: hhmmToMinutes(e.target.value) })}
          />
          <TextInput
            label="Fechamento"
            type="time"
            // Pedido do Bryan: aberto até meia-noite. "00:00" no fechamento
            // é o fim do dia (24:00); antes virava 0 e o sistema recusava.
            value={form.closeMinute >= 1440 ? "00:00" : minutesToHHMM(form.closeMinute)}
            onChange={(e) => patch({ closeMinute: e.target.value === "00:00" ? 1440 : hhmmToMinutes(e.target.value) })}
          />
        </div>

        <div>
          <span className="label mb-2 block text-steel-400">
            Dias fechados
          </span>
          <div className="flex flex-wrap gap-2">
            {WEEKDAYS.map((d, i) => {
              const off = form.closedWeekdays.includes(i);
              return (
                <button
                  key={d}
                  type="button"
                  aria-pressed={off}
                  onClick={() =>
                    patch({
                      closedWeekdays: off
                        ? form.closedWeekdays.filter((w) => w !== i)
                        : [...form.closedWeekdays, i].sort(),
                    })
                  }
                  className={`label rounded-full px-4 py-2.5 transition-colors ${
                    off
                      ? "border border-amber-400/40 bg-amber-400/10 text-amber-200"
                      : "border border-white/12 text-steel-300 hover:border-electric/40"
                  }`}
                >
                  {d}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <span className="label mb-2 flex items-center gap-2 text-steel-400">
            <Clock className="h-3.5 w-3.5" />
            Antecedência mínima
          </span>
          <div className="flex flex-wrap gap-2">
            {ADVANCE.map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => patch({ minAdvanceHours: h })}
                className={`label rounded-full px-4 py-2.5 transition-colors ${
                  form.minAdvanceHours === h
                    ? "btn-royal text-white"
                    : "border border-white/12 text-steel-300 hover:border-electric/40"
                }`}
              >
                {h === 0 ? "Sem mínimo" : `${h}h`}
              </button>
            ))}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <SelectInput
            label="Intervalo entre horários"
            value={form.slotMinutes}
            onChange={(e) => patch({ slotMinutes: Number(e.target.value) })}
          >
            {[10, 15, 20, 30, 45, 60].map((m) => (
              <option key={m} value={m}>
                {m} min
              </option>
            ))}
          </SelectInput>
          <TextInput
            label="Janela de agendamento (dias)"
            type="number"
            min={1}
            max={365}
            value={form.maxAdvanceDays || ""}
            onChange={(e) => patch({ maxAdvanceDays: Number(e.target.value) })}
          />
          <TextInput
            label="Comissão sugerida p/ novo barbeiro (%)"
            ajuda="Já vem preenchida ao cadastrar um barbeiro. A de cada um muda em Equipe."
            type="number"
            min={0}
            max={100}
            value={form.defaultBarberPct}
            onChange={(e) => patch({ defaultBarberPct: Number(e.target.value) })}
          />
        </div>

        <div className="rounded-2xl border border-electric/25 bg-electric/[0.04] p-4">
          <p className="label text-electric">Mensalistas</p>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <label className="block">
              <span className="label mb-2 block text-steel-400">Mensalista não marca a partir de</span>
              <input
                type="time"
                value={form.memberNightFrom === null ? "" : minutesToHHMM(form.memberNightFrom)}
                onChange={(e) => patch({ memberNightFrom: e.target.value ? hhmmToMinutes(e.target.value) : null })}
                className="w-full rounded-xl border border-white/10 bg-surface-2 px-4 py-3 text-white outline-none [color-scheme:dark] focus:border-electric/60"
              />
              <span className="mt-1.5 block text-xs text-steel-400">
                Deste horário em diante o mensalista não consegue marcar pelo site (nem pagando): a noite fica para os avulsos. O encaixe da equipe ainda pode, e sai avulso. Em branco = sem restrição.
              </span>
            </label>
            <div>
              <Toggle
                checked={form.autoCharge}
                onChange={(v) => patch({ autoCharge: v })}
                label="Cobrança automática da mensalidade"
                hint="3 dias antes de vencer, o sistema gera o Pix da mensalidade no Asaas e avisa o membro. Pagou, o plano renova sozinho."
              />
            </div>
            <label className="block sm:col-span-2">
              <span className="label mb-2 block text-steel-400">
                Desconto do mensalista depois dos atendimentos do mês (%)
              </span>
              <input
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                value={form.memberExtraDiscountPct}
                onChange={(e) => patch({ memberExtraDiscountPct: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })}
                className="w-full rounded-xl border border-white/10 bg-surface-2 px-4 py-3 text-white outline-none focus:border-electric/60 sm:w-40"
              />
              <span className="mt-1.5 block text-xs text-steel-400">
                No mês de 5 semanas o mensalista usa os atendimentos do plano e a 5ª semana sai avulsa. Este é o desconto
                dele nesse avulso (ex.: 20 = 20% off). 0 = preço normal. O app avisa o cliente quando os atendimentos acabam e
                quando renovam.
              </span>
            </label>
            <label className="block sm:col-span-2">
              <span className="label mb-2 block text-steel-400">Comissão no atendimento do plano</span>
              <select
                value={form.subscriptionCommissionBase === "PRECO_TABELA" ? "PRECO_TABELA" : "RATEIO"}
                onChange={(e) => patch({ subscriptionCommissionBase: e.target.value })}
                className="w-full rounded-xl border border-white/10 bg-surface-2 px-4 py-3 text-white outline-none focus:border-electric/60"
              >
                <option value="RATEIO">Rateio da mensalidade (valor do plano ÷ atendimentos do mês)</option>
                <option value="PRECO_TABELA">Preço de tabela do serviço</option>
              </select>
              <span className="mt-1.5 block text-xs text-steel-400">
                No rateio, um plano de R$ 100 com 4 atendimentos no mês vale R$ 25 por atendimento, e o barbeiro
                recebe a porcentagem dele sobre isso (50% = R$ 12,50). Vale para os atendimentos concluídos daqui em diante.
              </span>
            </label>
          </div>
        </div>

        <button
          type="button"
          onClick={save}
          disabled={pending}
          className="btn-royal label inline-flex items-center gap-2 rounded-full px-6 py-3.5 text-white disabled:opacity-50"
        >
          {pending && <Loader2 className="h-4 w-4 animate-spin" />}
          Salvar regras
        </button>
        <Feedback msg={msg} />
      </div>
    </Card>
  );
}

export function BlocksManager({
  blocks,
  team,
  today,
}: {
  blocks: {
    id: number;
    barberId: number | null;
    label: string;
    reason: string | null;
  }[];
  team: { id: number; shortName: string }[];
  today: string;
}) {
  const [dateKey, setDateKey] = useState(today);
  const [from, setFrom] = useState("12:00");
  const [to, setTo] = useState("13:00");
  const [barberId, setBarberId] = useState<string>("");
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState<Msg>(null);
  const [pending, start] = useTransition();

  function create() {
    setMsg(null);
    start(async () => {
      const res = await addBlock({
        dateKey,
        startMinute: hhmmToMinutes(from),
        endMinute: hhmmToMinutes(to),
        barberId: barberId ? Number(barberId) : null,
        reason,
      });
      setMsg(notify(res, "Criado."));
      if (res.ok) setReason("");
    });
  }

  function drop(id: number, rotulo: string) {
    // O horário volta a aparecer para os clientes na hora: um toque sem
    // querer no X abria a agenda de um feriado.
    if (!window.confirm(`Remover o bloqueio de ${rotulo}? O horário volta a ficar livre para agendar.`)) return;
    start(async () => {
      setMsg(notify(await removeBlock(id), "Bloqueio removido."));
    });
  }

  return (
    <div id="bloqueios" className="scroll-mt-24">
    <Card
      title="Bloqueios"
      desc="Folga, feriado, almoço ou manutenção. O horário some da agenda do cliente."
      icon={<Power className="h-5 w-5" />}
    >
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <TextInput
          label="Dia"
          type="date"
          min={today}
          value={dateKey}
          onChange={(e) => setDateKey(e.target.value)}
        />
        <TextInput
          label="Das"
          type="time"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
        <TextInput
          label="Até"
          type="time"
          value={to}
          onChange={(e) => setTo(e.target.value)}
        />
        <SelectInput
          label="Quem"
          value={barberId}
          onChange={(e) => setBarberId(e.target.value)}
        >
          <option value="">Barbearia toda</option>
          {team.map((b) => (
            <option key={b.id} value={b.id}>
              {b.shortName}
            </option>
          ))}
        </SelectInput>
        <TextInput
          label="Motivo (opcional)"
          value={reason}
          placeholder="Ex.: almoço"
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      <button
        type="button"
        onClick={create}
        disabled={pending}
        className="btn-royal label mt-4 inline-flex items-center gap-2 rounded-full px-5 py-3 text-white disabled:opacity-50"
      >
        {pending ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Plus className="h-4 w-4" />
        )}
        Bloquear
      </button>
      <Feedback msg={msg} />

      <div className="mt-5 border-t border-white/8 pt-5">
        {blocks.length === 0 ? (
          <p className="text-sm text-steel-400">Nenhum bloqueio ativo.</p>
        ) : (
          <ul className="space-y-2">
            {blocks.map((b) => (
              <li
                key={b.id}
                className="flex items-center justify-between gap-3 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-amber-100 first-letter:uppercase">
                    {b.label}
                  </p>
                  <p className="text-xs text-amber-200/70">
                    {b.barberId
                      ? team.find((t) => t.id === b.barberId)?.shortName ?? "Barbeiro desativado"
                      : "Barbearia toda"}
                    {b.reason ? ` · ${b.reason}` : ""}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => drop(b.id, b.label)}
                  aria-label="Remover bloqueio"
                  className="grid h-10 w-10 flex-none place-items-center rounded-full text-amber-200/70 transition-colors hover:bg-white/5 hover:text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
    </div>
  );
}

export function ShopInfo({
  settings,
}: {
  settings: {
    shopName: string;
    shopUnit: string;
    shopPhone: string;
    shopAddress: string;
    shopInstagram: string;
    shopHoursLabel: string;
  };
}) {
  const [f, setF] = useState(settings);
  const [msg, setMsg] = useState<Msg>(null);
  const [pending, start] = useTransition();

  return (
    <Card
      title="Dados da barbearia"
      desc="Aparecem no site, no rodapé e nas mensagens enviadas ao cliente."
      icon={<Store className="h-5 w-5" />}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextInput
          label="Nome"
          value={f.shopName}
          onChange={(e) => setF({ ...f, shopName: e.target.value })}
        />
        <TextInput
          label="Unidade"
          value={f.shopUnit}
          placeholder="Ex.: Unidade Cajuru"
          onChange={(e) => setF({ ...f, shopUnit: e.target.value })}
        />
        <TextInput
          label="WhatsApp"
          value={f.shopPhone}
          placeholder="(41) 9 0000-0000"
          onChange={(e) => setF({ ...f, shopPhone: e.target.value })}
        />
        <TextInput
          label="Instagram"
          value={f.shopInstagram}
          placeholder="@bryanwesley.barbearia"
          onChange={(e) => setF({ ...f, shopInstagram: e.target.value })}
        />
        <TextInput
          label="Endereço"
          value={f.shopAddress}
          placeholder="Rua, número — bairro, cidade"
          onChange={(e) => setF({ ...f, shopAddress: e.target.value })}
        />
        <TextInput
          label="Horário exibido"
          value={f.shopHoursLabel}
          placeholder="Ter — Sáb · 09h às 20h"
          onChange={(e) => setF({ ...f, shopHoursLabel: e.target.value })}
        />
      </div>
      <button
        type="button"
        onClick={() => {
          setMsg(null);
          start(async () => {
            const r = await saveShopInfo(f);
            setMsg(notify(r, "Salvo."));
          });
        }}
        disabled={pending}
        className="btn-royal label mt-4 inline-flex items-center gap-2 rounded-full px-6 py-3.5 text-white disabled:opacity-50"
      >
        {pending && <Loader2 className="h-4 w-4 animate-spin" />}
        Salvar dados
      </button>
      <Feedback msg={msg} />
    </Card>
  );
}
