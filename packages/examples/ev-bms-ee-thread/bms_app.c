#include <stdint.h>

extern void Rte_Write_CellTempPort_BMS_CellTemp(uint8_t value);
extern void Rte_Write_PackVoltagePort_BMS_PackVoltage(uint16_t value);

void Bms_UpdateTelemetry(int16_t rawTemp) {
  /* Intentional EE001 fault: 12-bit signed CAN-DBC BMS_CellTemp [-40, 125] stored in uint8_t */
  uint8_t BMS_CellTemp = (uint8_t)rawTemp;
  uint16_t BMS_PackVoltage = 4000;
  Rte_Write_CellTempPort_BMS_CellTemp(BMS_CellTemp);
  Rte_Write_PackVoltagePort_BMS_PackVoltage(BMS_PackVoltage);
}
