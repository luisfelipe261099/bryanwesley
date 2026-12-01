-- Pedido do Bryan: virou o mês, a tela do barbeiro zera. Cada lançamento
-- (pagamento, vale, guardar, pagar do cofrinho) passa a dizer a que mês se
-- refere: o acerto de novembro feito em 1º de dezembro conta em novembro.
ALTER TABLE `barber_payouts` ADD `referencia` char(7);
--> statement-breakpoint
UPDATE `barber_payouts` SET `referencia` = date_format(`paid_at` - interval 3 hour, '%Y-%m') WHERE `referencia` IS NULL;
