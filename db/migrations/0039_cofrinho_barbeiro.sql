-- Pedido do Bryan: o "cofrinho" do barbeiro. No acerto, parte do que ele
-- tem a receber pode ficar guardada na barbearia (GUARDAR) e ser paga
-- depois (RETIRAR). PAGAMENTO é o pagamento direto, como já era.
ALTER TABLE `barber_payouts` ADD `tipo` enum('PAGAMENTO','GUARDAR','RETIRAR') NOT NULL DEFAULT 'PAGAMENTO';
